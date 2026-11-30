/* Audio sidecar.

   Browsers cannot decode some audio formats (AC-3 / Dolby Digital, E-AC-3, ...).
   When a file has such a track we leave the <video> showing the picture (muted)
   and play the sound ourselves:

     file -> decode worker (demux + decode + downmix) -> AudioWorklet -> speakers
                                                              \-> stream track -> WebRTC

   The video element is the master clock. We read where it is and steer the audio
   to match: a skip or hold for big errors, a tiny playback-rate nudge for small
   drift, and compensation for the sound card's output latency.

   The decoder code is only downloaded when a file needs it (see vendor/). */

const NATIVE = new Set(['aac', 'opus', 'mp3', 'vorbis', 'flac']);
const NEEDS = new Set(['ac3', 'eac3']);
const CAN_PLAY = { ac3: 'audio/mp4; codecs="ac-3"', eac3: 'audio/mp4; codecs="ec-3"' };
const PROBE = /\.(mkv|mk3d|mka|mp4|m4v|mov|ts|m2ts|mts)$/i;
const PROBE_MIME = /matroska|mp4|quicktime|mp2t/i;

/** Only open files whose container can hold such audio; WebM never does. */
export const shouldProbe = file => !!file && (PROBE.test(file.name || '') || PROBE_MIME.test(file.type || ''));

export const supported = () =>
  typeof AudioWorkletNode !== 'undefined' && typeof Worker !== 'undefined' && typeof AudioContext !== 'undefined';

function nativeOk(codec) {
  const q = CAN_PLAY[codec];
  if (!q) return false;
  try { return document.createElement('video').canPlayType(q) === 'probably'; } catch { return false; }
}

const channelLabel = n => ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[n] || (n ? `${n}ch` : ''));

/* One AudioContext for the page: browsers cap how many may exist. */
let shared = null;
let users = 0;
function sharedContext() {
  if (!shared) {
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback' });
    shared = { ctx, ready: ctx.audioWorklet.addModule(new URL('./sidecar-worklet.js', import.meta.url)) };
  }
  return shared.ready.then(() => shared.ctx);
}

export class AudioSidecar {
  /** hooks: onState(state), onTrack(MediaStreamTrack | null), onBlocked() */
  constructor(video, hooks = {}) {
    this.v = video;
    this.h = hooks;
    this.state = { status: 'probing', tracks: [], selected: null, label: '', message: '' };
    this.tracks = [];
    this.worker = null;
    this.ctx = null;
    this.node = null;
    this.gain = null;
    this.delay = null;
    this.dest = null;
    this.audioTrack = null;
    this.active = false;
    this.disposed = false;
    this.vol = 1;
    this.muted = false;

    this.gen = 0;
    this.pos = null;
    this.playing = false;
    this.curRate = 1;
    this.nudge = 0;
    this.catchUntil = 0;
    this.holdOff = 0;
    this.lastDiff = 0;
    this.lastLat = -1;
    this.alignT = 0;
    this.alignWall = 0;
    this._unbind = [];
    this._probeTimer = null;
  }

  get status() { return this.state.status; }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    if (!this.disposed) this.h.onState?.(this.state);
  }

  /* ── probing ──────────────────────────────────────────────── */

  attach(file) {
    this._set({ status: 'probing' });
    try {
      this.worker = new Worker(new URL('./audio-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      this._set({ status: 'off', message: err.message });
      return;
    }
    this.worker.onmessage = e => this._onWorker(e.data);
    this.worker.onerror = e => this._fail(e.message || 'the audio worker failed to start');
    this.worker.postMessage({ type: 'init', file });
    this._probeTimer = setTimeout(() => {
      if (this.state.status === 'probing') this._fail('reading the audio tracks timed out');
    }, 25000);
  }

  _onWorker(m) {
    if (this.disposed) return;
    if (m.type === 'probed') { clearTimeout(this._probeTimer); this._decide(m); }
    else if (m.type === 'error') this._fail(m.message);
  }

  _decide({ tracks, primary }) {
    this.tracks = tracks;
    const usable = tracks.filter(t => t.canDecode);
    const listing = usable.map(t => ({
      index: t.index, label: t.label, channels: t.channels, lang: t.lang, name: t.name,
    }));

    if (!tracks.length) {
      this._set({ status: 'off', tracks: [] });
      this._stopWorker();
      return;
    }

    const p = tracks[primary] || tracks[0];
    const codec = p.codec;
    let engage = null; // index to engage, -1 for "cannot", null for "browser handles it"
    if (NEEDS.has(codec)) {
      if (!nativeOk(codec)) engage = p.canDecode ? p.index : -1;
    } else if (!codec || !(NATIVE.has(codec) || codec.startsWith('pcm') || codec === 'ulaw' || codec === 'alaw')) {
      engage = p.canDecode ? p.index : -1;
    }

    if (engage === -1) {
      this._set({
        status: 'unsupported', tracks: listing, selected: null, label: p.label,
        message: `This file's ${p.label} audio can't be decoded in a browser${listing.length ? ' (another audio track is available)' : ''}.`,
      });
      if (!listing.length) this._stopWorker();
      return;
    }
    if (engage === null) {
      this._set({ status: 'native', tracks: listing, selected: null, label: p.label });
      if (listing.length < 2) this._stopWorker();
      return;
    }
    this._set({ tracks: listing });
    this.select(engage);
  }

  /** Pick an audio track by index, or null for the browser's own default. */
  async select(index) {
    if (this.disposed) return;
    if (index == null) {
      this._teardownAudio();
      this._set({ status: 'native', selected: null, label: '' });
      return;
    }
    const t = this.tracks[index];
    if (!t || !t.canDecode) return;
    this._teardownAudio();
    this._set({ status: 'loading', selected: index, label: `${t.label} ${channelLabel(t.channels)}`.trim() });
    try {
      await this._graph();
    } catch (err) {
      this._fail(err.message || 'audio output is not available');
      return;
    }
    if (this.disposed) return;

    const ch = new MessageChannel();
    this.node.port.postMessage({ type: 'port', port: ch.port1 }, [ch.port1]);
    this.worker.postMessage({ type: 'open', index, port: ch.port2 }, [ch.port2]);

    this.active = true;
    this.gen = 0;
    this.pos = null;
    this.playing = false;
    this.nudge = 0;
    this.curRate = 1;
    this.v.muted = true; // the sidecar is now the only sound
    this._bind();
    this._volume();
    this.h.onTrack?.(this.audioTrack);
    this._set({ status: 'active' });
    this._resume();
    this._align(true);
    this._sync();
  }

  /* ── audio graph ──────────────────────────────────────────── */

  async _graph() {
    if (this.node) return;
    const ctx = await sharedContext();
    if (this.disposed) return;
    this.ctx = ctx;
    users++;
    this.node = new AudioWorkletNode(ctx, 'w2g-sidecar', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
    });
    this.gain = ctx.createGain();
    this.delay = ctx.createDelay(1);
    this.dest = ctx.createMediaStreamDestination();
    this.dest.channelCount = 2;
    this.dest.channelCountMode = 'explicit';
    this.node.connect(this.gain).connect(ctx.destination);   // speakers
    this.node.connect(this.delay).connect(this.dest);        // stream branch, delayed to match the picture
    this.audioTrack = this.dest.stream.getAudioTracks()[0];
    this.node.port.onmessage = e => { if (e.data?.type === 'pos') this._onPos(e.data); };
  }

  _teardownAudio() {
    const wasActive = this.active;
    this.active = false;
    this.playing = false;
    for (const off of this._unbind.splice(0)) off();
    if (this.node) {
      try { this.node.port.postMessage({ type: 'dispose' }); } catch { /* closed */ }
      try { this.node.disconnect(); this.gain.disconnect(); this.delay.disconnect(); } catch { /* already */ }
      try { this.audioTrack?.stop(); } catch { /* ended */ }
      this.node = this.gain = this.delay = this.dest = this.audioTrack = null;
      users = Math.max(0, users - 1);
      if (users === 0) this.ctx?.suspend().catch(() => {});
    }
    if (wasActive) this.h.onTrack?.(null);
  }

  _bind() {
    const v = this.v;
    const on = (ev, fn) => { v.addEventListener(ev, fn); this._unbind.push(() => v.removeEventListener(ev, fn)); };
    for (const ev of ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'ended', 'canplay']) on(ev, () => this._sync());
    on('ratechange', () => this._pushRate());
    on('emptied', () => { this.pos = null; });
  }

  /* ── clock ────────────────────────────────────────────────── */

  _shouldPlay() {
    const v = this.v;
    return !v.paused && !v.ended && !v.seeking && v.readyState >= 3;
  }

  _latency() {
    const c = this.ctx;
    const l = Number.isFinite(c.outputLatency) && c.outputLatency > 0 ? c.outputLatency : c.baseLatency || 0;
    return Math.min(l, 0.6);
  }

  _sync() {
    if (!this.active) return;
    const should = this._shouldPlay();
    if (should === this.playing) return;
    this.playing = should;
    this.node.port.postMessage({ type: 'play', on: should });
    if (should) {
      this._resume();
      this._align(false);
    }
  }

  /** Put the audio read head where the picture is (plus output latency). */
  _align(force) {
    if (!this.active) return;
    const lat = this._latency();
    const t = this.v.currentTime + lat;
    const p = this.pos;
    const now = performance.now();
    // A decode run was just started near here and has not reported yet (play pressed
    // right after loading): let it finish and catch up instead of restarting it.
    if (!force && !p && this.gen > 0 && now - this.alignWall < 2000 && Math.abs(t - this.alignT) < 0.4) {
      this.catchUntil = now + 2500;
      return;
    }
    if (!force && p && p.gen === this.gen && p.started && t >= p.start + 0.05 && t <= p.end - 0.2) {
      this.node.port.postMessage({ type: 'seekTo', t });        // already buffered: instant
      this.catchUntil = performance.now() + 1500;
      this.holdOff = performance.now() + 150;
      return;
    }
    this.gen++;
    this.pos = null;
    this.alignT = t;
    this.alignWall = performance.now();
    this.node.port.postMessage({ type: 'flush', gen: this.gen });
    this.worker.postMessage({ type: 'seek', gen: this.gen, time: t });
    this.catchUntil = performance.now() + 2500;
    this.holdOff = performance.now() + 300;
  }

  _pushRate() {
    if (!this.active) return;
    this.curRate = this.v.playbackRate * (1 + this.nudge);
    this.node.port.postMessage({ type: 'rate', rate: this.curRate });
  }

  _onPos(p) {
    if (!this.active) return;
    if (p.gen === this.gen) this.pos = p;
    // Safety net: a decode run that produced nothing for 2 s is restarted.
    if (this.playing && p.gen === this.gen && !p.started && performance.now() - this.alignWall > 2000) {
      this._align(true);
      return;
    }
    this._control(p);
  }

  _control(p) {
    if (!this.playing || p.gen !== this.gen || !p.started) return;
    const now = performance.now();
    const lat = this._latency();

    // The stream branch lags by the output latency so remote guests stay lip-synced.
    if (Math.abs(lat - this.lastLat) > 0.005) {
      this.lastLat = lat;
      this.delay.delayTime.setTargetAtTime(lat, this.ctx.currentTime, 0.05);
    }
    if (now < this.holdOff) return;

    const head = p.t + (this.ctx.currentTime - p.ctx) * this.curRate;   // read head, extrapolated to now
    const diff = head - lat - this.v.currentTime;                       // positive: sound is ahead of the picture
    this.lastDiff = diff;
    const ad = Math.abs(diff);
    const catching = now < this.catchUntil;

    if (ad > 0.3 || (catching && ad > 0.04)) {
      if (diff < 0) {
        if (p.end - head > -diff + 0.3) this.node.port.postMessage({ type: 'skip', sec: -diff });
        else { this._align(true); return; }
      } else {
        this.node.port.postMessage({ type: 'hold', sec: diff });
      }
      this.holdOff = now + 250;
      this._setNudge(0);
    } else if (ad > 0.012) {
      this._setNudge(Math.max(-0.02, Math.min(0.02, -diff * 0.4)));
    } else if (this.nudge !== 0) {
      this._setNudge(0);
    }
  }

  _setNudge(n) {
    if (Math.abs(n - this.nudge) < 0.0005) return;
    this.nudge = n;
    this._pushRate();
  }

  /* ── volume and context ───────────────────────────────────── */

  setVolume(v) { this.vol = v; this._volume(); }
  setMuted(m) { this.muted = m; this._volume(); }

  _volume() {
    if (!this.gain) return;
    this.gain.gain.setTargetAtTime(this.muted ? 0 : this.vol, this.ctx.currentTime, 0.02);
  }

  /** Browsers start audio suspended until the user has interacted with the page. */
  _resume() {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'running') return;
    ctx.resume().catch(() => {});
    setTimeout(() => {
      if (!this.disposed && this.active && this.playing && ctx.state !== 'running') this.h.onBlocked?.();
    }, 500);
  }

  resume() { this._resume(); }

  /** Numbers for diagnostics and tests. */
  stats() {
    return {
      status: this.state.status, gen: this.gen, diff: this.lastDiff, latency: this.ctx ? this._latency() : 0,
      underruns: this.pos?.underruns || 0, buffered: this.pos ? this.pos.end - this.pos.t : 0,
      nudge: this.nudge, ctxState: this.ctx?.state || '',
    };
  }

  /* ── teardown ─────────────────────────────────────────────── */

  _fail(message) {
    if (this.disposed) return;
    this._teardownAudio();
    this._stopWorker();
    this._set({ status: 'error', message: message || 'audio decoding failed' });
  }

  _stopWorker() {
    clearTimeout(this._probeTimer);
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    try { w.postMessage({ type: 'dispose' }); } catch { /* gone */ }
    setTimeout(() => { try { w.terminate(); } catch { /* gone */ } }, 100);
  }

  dispose() {
    if (this.disposed) return;
    this._teardownAudio();
    this._stopWorker();
    this.disposed = true;
  }
}
