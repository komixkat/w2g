/* Local file playback, a cheap file fingerprint, live capture for stream
   mode, and a follower that keeps a guest's copy in sync with the host. */

import { hex, sha256 } from './util.js';

/** Size plus three 64 KB slices (start, middle, end). Instant, and enough to
    tell whether two people opened the same file. */
export async function fingerprint(file) {
  const SL = 64 * 1024;
  const size = file.size;
  const mid = Math.max(0, Math.floor(size / 2) - SL / 2);
  const bufs = await Promise.all([
    file.slice(0, SL).arrayBuffer(),
    file.slice(mid, mid + SL).arrayBuffer(),
    file.slice(Math.max(0, size - SL)).arrayBuffer(),
  ]);
  const head = new TextEncoder().encode(`${size}:`);
  const all = new Uint8Array(head.length + bufs.reduce((n, b) => n + b.byteLength, 0));
  all.set(head, 0);
  let off = head.length;
  for (const b of bufs) { all.set(new Uint8Array(b), off); off += b.byteLength; }
  return hex(await sha256(all)).slice(0, 16);
}

export class LocalPlayer {
  constructor(video) {
    this.video = video;
    this.url = null;
    this.stream = null;
    this.file = null;
  }

  get loaded() { return !!this.url; }

  get canCapture() {
    return typeof this.video.captureStream === 'function' ||
      typeof this.video.mozCaptureStream === 'function';
  }

  /** Best-effort check that the browser actually decoded an audio track. */
  get decodedAudio() {
    const v = this.video;
    if (typeof v.webkitAudioDecodedByteCount === 'number') return v.webkitAudioDecodedByteCount;
    if (typeof v.mozHasAudio === 'boolean') return v.mozHasAudio ? 1 : 0;
    return null;
  }

  /** Point the element at a File and wait until it is decodable. */
  async load(file) {
    this.release();
    this.url = URL.createObjectURL(file);
    this.file = file;
    const v = this.video;
    v.removeAttribute('data-live');
    v.srcObject = null;
    v.src = this.url;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(new Error('timed out reading this file')), 20000);
      const ok = () => done();
      const bad = () => done(new Error('this browser cannot play that file'));
      function done(err) {
        clearTimeout(timer);
        v.removeEventListener('loadedmetadata', ok);
        v.removeEventListener('error', bad);
        err ? reject(err) : resolve();
      }
      v.addEventListener('loadedmetadata', ok);
      v.addEventListener('error', bad);
      v.load();
    }).catch(err => { this.release(); throw err; });

    return {
      name: file.name,
      size: file.size,
      mime: file.type || '',
      duration: Number.isFinite(v.duration) ? v.duration : 0,
    };
  }

  /** The element's output as a MediaStream (video + audio), for stream mode. */
  capture() {
    if (this.stream) return this.stream;
    const fn = this.video.captureStream?.bind(this.video) || this.video.mozCaptureStream?.bind(this.video);
    if (!fn) throw new Error('this browser cannot stream video (try Chrome, Edge or Firefox)');
    this.stream = fn();
    return this.stream;
  }

  stopCapture() {
    if (!this.stream) return;
    for (const t of this.stream.getTracks()) { try { t.stop(); } catch { /* ended */ } }
    this.stream = null;
  }

  release() {
    // A captured element stays bound to its old source until the tracks stop.
    this.stopCapture();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.file = null;
    const v = this.video;
    if (v.srcObject) v.srcObject = null;
    if (v.getAttribute('src') !== null) {
      v.removeAttribute('src');
      try { v.load(); } catch { /* nothing to reset */ }
    }
    v.removeAttribute('data-live');
    v.playbackRate = 1;
  }

  snapshot() {
    const v = this.video;
    return {
      playing: !v.paused && !v.ended,
      time: Number.isFinite(v.currentTime) ? v.currentTime : 0,
      dur: Number.isFinite(v.duration) ? v.duration : 0,
    };
  }
}

/** Keeps a local copy aligned with the host: hard seek when far off, a gentle
    playback-rate nudge when slightly off, so nobody hears a jump. */
export class Follower {
  constructor(video, { onBlocked } = {}) {
    this.v = video;
    this.onBlocked = onBlocked;
    this.anchor = null;
    this.timer = null;
  }

  start() {
    if (!this.timer) this.timer = setInterval(() => this.tick(), 400);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.anchor = null;
    if (this.v.playbackRate !== 1) this.v.playbackRate = 1;
  }

  /** `lag` is the estimated one-way delay in seconds. */
  apply(state, lag = 0) {
    this.anchor = {
      playing: !!state.playing,
      time: Number(state.time) + (state.playing ? lag : 0),
      at: performance.now(),
    };
    this.tick();
  }

  expected() {
    const a = this.anchor;
    if (!a) return 0;
    return a.playing ? a.time + (performance.now() - a.at) / 1000 : a.time;
  }

  tick() {
    const v = this.v;
    const a = this.anchor;
    if (!this.timer || !a || v.readyState < 1 || v.seeking) return;

    let want = this.expected();
    if (Number.isFinite(v.duration)) want = Math.min(want, v.duration);

    if (!a.playing) {
      if (!v.paused) v.pause();
      if (Math.abs(v.currentTime - a.time) > 0.2) v.currentTime = a.time;
      if (v.playbackRate !== 1) v.playbackRate = 1;
      return;
    }

    if (v.paused && !v.ended) v.play().catch(() => this.onBlocked?.());

    const diff = v.currentTime - want; // positive: we are ahead
    if (Math.abs(diff) > 1.5) {
      v.currentTime = want;
      v.playbackRate = 1;
    } else if (Math.abs(diff) > 0.15) {
      v.playbackRate = Math.max(0.9, Math.min(1.1, 1 - diff * 0.5));
    } else if (v.playbackRate !== 1) {
      v.playbackRate = 1;
    }
  }

  async resume() {
    try { await this.v.play(); } catch { /* still blocked */ }
    this.tick();
  }
}
