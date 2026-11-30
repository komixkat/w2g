/* Audio decode worker.

   Reads one audio track out of a media file (MKV, MP4, ...) in small windows
   with File.slice, decodes it (AC-3/E-AC-3 through a WebAssembly decoder, other
   codecs through WebCodecs), downmixes to stereo, and sends PCM straight to the
   AudioWorklet over a MessagePort. It stays a few seconds ahead of the playhead
   and idles when the buffer is full, so memory and CPU stay low whatever the
   size of the file. */

import {
  Input, BlobSource, AudioSampleSink, MATROSKA, WEBM, MP4, QTFF, MPEG_TS, loadAc3,
} from '../vendor/mb/entry.js';

const SR = 48000;
const AHEAD = 6;        // seconds of decoded audio to keep ahead of the playhead
const CHUNK = 4096;     // frames per message (~85 ms)

let input = null;
let tracks = [];        // mediabunny track objects
let sink = null;
let port = null;        // to the AudioWorklet
let gen = 0;
let token = 0;          // bumps on every seek; stale decode loops notice and stop
let status = { gen: -1, t: 0, end: 0 };
let wake = null;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CODEC_LABEL = {
  A_DTS: 'DTS', 'A_DTS/EXPRESS': 'DTS Express', 'A_DTS/LOSSLESS': 'DTS-HD MA',
  A_TRUEHD: 'TrueHD', A_MLP: 'MLP', A_AC3: 'AC-3', A_EAC3: 'E-AC-3',
};

function describe(track, index, canDecode) {
  const id = typeof track.internalCodecId === 'string' ? track.internalCodecId : '';
  return {
    index,
    id: track.id,
    codec: track.codec || null,
    label: CODEC_LABEL[id] || (track.codec ? track.codec.toUpperCase() : id.replace(/^A_/, '') || 'unknown'),
    channels: track.numberOfChannels || 0,
    rate: track.sampleRate || 0,
    lang: track.languageCode || '',
    name: typeof track.name === 'string' ? track.name : '',
    canDecode,
  };
}

/* ── messages ─────────────────────────────────────────────── */

self.onmessage = async ev => {
  const m = ev.data;
  try {
    if (m.type === 'init') await init(m.file);
    else if (m.type === 'open') open(m.index, m.port);
    else if (m.type === 'seek') seek(m.gen, m.time);
    else if (m.type === 'dispose') dispose();
  } catch (err) {
    post({ type: 'error', message: String(err?.message || err) });
  }
};

async function init(file) {
  input = new Input({ source: new BlobSource(file), formats: [MATROSKA, WEBM, MP4, QTFF, MPEG_TS] });
  tracks = await input.getAudioTracks();

  // Register the AC-3 decoder only if some track needs it (a ~300 KB download).
  if (tracks.some(t => t.codec === 'ac3' || t.codec === 'eac3')) await loadAc3();

  const list = [];
  for (let i = 0; i < tracks.length; i++) {
    let ok = false;
    try { ok = await tracks[i].canDecode(); } catch { ok = false; }
    list.push(describe(tracks[i], i, ok));
  }
  let primary = 0;
  try {
    const p = await input.getPrimaryAudioTrack();
    const at = p ? tracks.indexOf(p) : -1;
    if (at >= 0) primary = at;
  } catch { /* first track */ }
  post({ type: 'probed', tracks: list, primary });
}

function open(index, p) {
  port = p;
  port.onmessage = e => {
    if (e.data?.type === 'buf') { status = e.data; wake?.(); }
  };
  sink = new AudioSampleSink(tracks[index]);
}

function seek(g, time) {
  gen = g;
  status = { gen: -1, t: 0, end: 0 };
  const my = ++token;
  decode(my, g, Math.max(0, time)).catch(err => {
    if (my === token) post({ type: 'error', message: String(err?.message || err) });
  });
}

function dispose() {
  token++;
  try { input?.dispose?.(); } catch { /* ignore */ }
  input = null;
  sink = null;
  try { port?.close(); } catch { /* ignore */ }
  port = null;
  self.close();
}

/* ── decode loop ──────────────────────────────────────────── */

/* How far ahead of the playhead we have already sent. Counting our own output
   (instead of the worklet's delayed reports) keeps the overshoot to one chunk
   even though decoding is far faster than real time. */
async function waitForRoom(my, g, sentEnd, start) {
  for (;;) {
    const playhead = status.gen === g && status.started ? status.t : start;
    if (my !== token || sentEnd() - playhead <= AHEAD) return;
    await Promise.race([new Promise(r => { wake = r; }), sleep(120)]);
  }
}

async function decode(my, g, start) {
  let t0 = null;            // media time of the first frame we send
  let sent = 0;             // frames sent in this run
  let accL = new Float32Array(CHUNK * 2);
  let accR = new Float32Array(CHUNK * 2);
  let acc = 0;

  const flush = () => {
    if (!acc || my !== token) { acc = 0; return; }
    const l = accL.slice(0, acc);
    const r = accR.slice(0, acc);
    port.postMessage({ type: 'pcm', gen: g, t0: t0 + (sent - acc) / SR, l, r }, [l.buffer, r.buffer]);
    acc = 0;
  };

  const push = (l, r) => {
    let off = 0;
    while (off < l.length) {
      if (acc === accL.length) {
        const nl = new Float32Array(accL.length * 2); nl.set(accL); accL = nl;
        const nr = new Float32Array(accR.length * 2); nr.set(accR); accR = nr;
      }
      const k = Math.min(l.length - off, accL.length - acc);
      accL.set(l.subarray(off, off + k), acc);
      accR.set(r.subarray(off, off + k), acc);
      acc += k; sent += k; off += k;
      if (acc >= CHUNK) flush();
    }
  };

  for await (const sample of sink.samples(start)) {
    if (my !== token) { sample.close(); break; }

    let { l, r } = toStereo48k(sample);
    let ts = sample.timestamp;
    sample.close();

    // Drop what comes before the requested start.
    if (ts < start) {
      const cut = Math.round((start - ts) * SR);
      if (cut >= l.length) continue;
      l = l.subarray(cut); r = r.subarray(cut);
      ts = start;
    }
    if (t0 === null) t0 = ts;

    // Keep the timeline honest: fill gaps with silence, trim overlaps.
    const expected = t0 + sent / SR;
    const gap = ts - expected;
    if (gap > 0.005) {
      const n = Math.round(gap * SR);
      push(new Float32Array(n), new Float32Array(n));
    } else if (gap < -0.005) {
      const cut = Math.round(-gap * SR);
      if (cut >= l.length) continue;
      l = l.subarray(cut); r = r.subarray(cut);
    }

    push(l, r);
    await waitForRoom(my, g, () => t0 + sent / SR, start);
  }

  if (my === token) {
    flush();
    port.postMessage({ type: 'end', gen: g });
  }
}

/* ── PCM conversion ───────────────────────────────────────── */

/* Mix levels for the downmix. Dialogue (centre) stays prominent, surrounds sit
   behind, LFE is dropped. The worklet has a soft limiter for loud peaks. */
const C = 0.8;
const S = 0.55;
const MASTER = 0.9;

function toStereo48k(sample) {
  const n = sample.numberOfFrames;
  const ch = sample.numberOfChannels;
  const planes = [];
  for (let c = 0; c < ch; c++) {
    const a = new Float32Array(n);
    sample.copyTo(a, { planeIndex: c, format: 'f32-planar' });
    planes.push(a);
  }

  let l;
  let r;
  if (ch === 1) {
    l = planes[0]; r = planes[0];
  } else if (ch === 2) {
    l = planes[0]; r = planes[1];
  } else {
    // Web Audio channel order: 3.0 L R C | quad L R SL SR | 5.0 L R C SL SR
    // | 5.1 L R C LFE SL SR | 6.1 L R C LFE SC SL SR | 7.1 L R C LFE SL SR BL BR
    l = new Float32Array(n);
    r = new Float32Array(n);
    const P = planes;
    const hasC = ch === 3 || ch === 5 || ch >= 6;
    const sl = ch === 4 ? 2 : ch === 5 ? 3 : ch === 6 ? 4 : ch === 7 ? 5 : ch >= 8 ? 4 : -1;
    const sr = ch === 4 ? 3 : ch === 5 ? 4 : ch === 6 ? 5 : ch === 7 ? 6 : ch >= 8 ? 5 : -1;
    const bl = ch >= 8 ? 6 : -1;
    const br = ch >= 8 ? 7 : -1;
    const sc = ch === 7 ? 4 : -1;
    const k = ch <= 6 ? MASTER : MASTER * 0.85;
    for (let i = 0; i < n; i++) {
      let a = P[0][i];
      let b = P[1][i];
      if (hasC) { const c = P[2][i] * C; a += c; b += c; }
      if (sl >= 0) { a += P[sl][i] * S; b += P[sr][i] * S; }
      if (bl >= 0) { a += P[bl][i] * S * 0.7; b += P[br][i] * S * 0.7; }
      if (sc >= 0) { const c = P[sc][i] * S * 0.7; a += c; b += c; }
      l[i] = a * k;
      r[i] = b * k;
    }
  }

  if (sample.sampleRate !== SR) {
    const mono = r === l;
    l = resample(l, sample.sampleRate);
    r = mono ? l : resample(r, sample.sampleRate);
  }
  return { l, r };
}

/* Linear resampler, only used for the rare file that is not 48 kHz. */
function resample(src, from) {
  const ratio = from / SR;
  const n = Math.max(1, Math.floor(src.length / ratio));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * ratio;
    const i0 = Math.floor(p);
    const f = p - i0;
    const a = src[i0];
    const b = src[Math.min(i0 + 1, src.length - 1)];
    out[i] = a + (b - a) * f;
  }
  return out;
}
