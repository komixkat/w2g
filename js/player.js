/* Local file playback, a cheap file fingerprint, live capture for stream
   mode, and a follower that keeps a guest's copy in sync with the host. */

import { hex, sha256 } from './util.js';
import { AudioSidecar, shouldProbe, supported as sidecarSupported } from './sidecar.js';
import { createLocalMedia, releaseLocalMedia, hasRangeTransport } from './localmedia.js';

const IS_FIREFOX = /(?:Firefox|FxiOS)\//.test(navigator.userAgent);

const isMatroska = file =>
  /\.(mkv|mk3d|mka)$/i.test(file?.name || '') || /matroska/i.test(file?.type || '');

/** Seek precisely. A video played through the range worker (see localmedia.js)
    can be seeked anywhere, so use the ordinary frame-accurate seek. If it fell
    back to a blob: URL on Firefox, an ordinary seek into a large Matroska file
    can wedge the reader, so land on a keyframe with `fastSeek()` instead. */
export function seekVideo(video, time, file = null) {
  if (Math.abs(video.currentTime - time) < 0.05) return;
  const plain = hasRangeTransport(video) || !isMatroska(file) || !IS_FIREFOX ||
    typeof video.fastSeek !== 'function';
  if (plain) {
    video.currentTime = time;
    return;
  }
  try {
    video.fastSeek(time);
  } catch {
    video.currentTime = time;   // fastSeek can refuse odd times; never leave it stuck
  }
}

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

    // Audio the browser cannot decode (AC-3, ...) is played by the sidecar.
    this.sidecar = null;
    this.audioState = { status: 'off', tracks: [], selected: null, label: '', message: '' };
    this.onAudio = null;      // (state) => void
    this.onBlocked = null;    // () => void, when audio is waiting for a user gesture
    this.onTrackChange = null; // () => void, when the sidecar's audio track appears or goes away
    this.userVolume = 1;
    this.userMuted = false;
    this._base = null;        // the raw captureStream() of the element
    this._key = '';
    this._media = null;      // { url, managed, release() } from localmedia.js
  }

  get sidecarActive() { return !!this.sidecar?.active; }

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
    this.file = file;
    const media = await createLocalMedia(file, this.video);
    this._media = media;
    this.url = media.url;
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

    this._startSidecar(file);

    return {
      name: file.name,
      size: file.size,
      mime: file.type || '',
      duration: Number.isFinite(v.duration) ? v.duration : 0,
    };
  }

  /** The element's output as a MediaStream, for stream mode. When the sidecar
      plays the sound, the stream is the captured picture plus the sidecar's
      audio track (the element itself has no usable audio). */
  capture() {
    const fn = this.video.captureStream?.bind(this.video) || this.video.mozCaptureStream?.bind(this.video);
    if (!fn) throw new Error('this browser cannot stream video (try Chrome, Edge or Firefox)');
    if (!this._base) this._base = fn();

    const audio = this.sidecar?.audioTrack || null;
    if (!audio) {
      this._key = '';
      this.stream = this._base;
      return this.stream;
    }
    // Capture tracks can appear a moment after playback starts; rebuild when they change.
    const video = this._base.getVideoTracks()[0] || null;
    const key = `${video?.id || ''}|${audio.id}`;
    if (this._key !== key || !this.stream) {
      this.stream = new MediaStream([...(video ? [video] : []), audio]);
      this._key = key;
    }
    return this.stream;
  }

  stopCapture() {
    if (this._base) {
      for (const t of this._base.getTracks()) { try { t.stop(); } catch { /* ended */ } }
    }
    this._base = null;
    this.stream = null;
    this._key = '';
  }

  /* ── audio sidecar ──────────────────────────────────────── */

  _startSidecar(file) {
    this._stopSidecar();
    if (!sidecarSupported() || !shouldProbe(file)) {
      this._audioState({ status: 'off', tracks: [], selected: null, label: '', message: '' });
      return;
    }
    const sc = new AudioSidecar(this.video, {
      onState: st => { if (this.sidecar === sc) this._audioState(st); },
      onTrack: () => {
        if (this.sidecar !== sc) return;
        this.stream = null;           // rebuild the composite stream on the next capture()
        this.video.muted = sc.active ? true : this.userMuted;
        this.onTrackChange?.();
      },
      onBlocked: () => this.onBlocked?.(),
    });
    sc.setVolume(this.userVolume);
    sc.setMuted(this.userMuted);
    this.sidecar = sc;
    sc.attach(file);
  }

  _stopSidecar() {
    const sc = this.sidecar;
    this.sidecar = null;
    if (sc) sc.dispose();
    this.video.muted = this.userMuted;
    this._audioState({ status: 'off', tracks: [], selected: null, label: '', message: '' });
  }

  _audioState(st) {
    this.audioState = st;
    this.onAudio?.(st);
  }

  /** Volume and mute go to the sidecar when it owns the sound. */
  setVolume(v) {
    this.userVolume = v;
    this.video.volume = v;
    this.sidecar?.setVolume(v);
  }

  setMuted(m) {
    this.userMuted = m;
    this.sidecar?.setMuted(m);
    this.video.muted = this.sidecarActive ? true : m;
  }

  /** Pick an audio track (index), or null for the browser's default. */
  selectAudioTrack(index) {
    if (!this.sidecar) return;
    this.sidecar.select(index);
    if (index == null) this.video.muted = this.userMuted;
  }

  resumeAudio() { this.sidecar?.resume(); }

  release() {
    this._stopSidecar();
    // A captured element stays bound to its old source until the tracks stop.
    this.stopCapture();
    const v = this.video;
    if (v.srcObject) v.srcObject = null;
    if (v.getAttribute('src') !== null) {
      v.removeAttribute('src');
      try { v.load(); } catch { /* nothing to reset */ }
    }
    if (this._media) {
      releaseLocalMedia(this._media, v);
      this._media = null;
    }
    this.url = null;
    this.file = null;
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
  constructor(video, { onBlocked, file = null } = {}) {
    this.v = video;
    this.onBlocked = onBlocked;
    this.anchor = null;
    this.timer = null;
    this._file = typeof file === 'function' ? file : () => file;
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
      if (Math.abs(v.currentTime - a.time) > 0.2) seekVideo(v, a.time, this._file());
      if (v.playbackRate !== 1) v.playbackRate = 1;
      return;
    }

    if (v.paused && !v.ended) v.play().catch(() => this.onBlocked?.());

    const diff = v.currentTime - want; // positive: we are ahead
    if (Math.abs(diff) > 1.5) {
      seekVideo(v, want, this._file());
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
