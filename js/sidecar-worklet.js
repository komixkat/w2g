/* AudioWorklet: plays decoded PCM from a ring buffer.

   Runs on the audio thread and allocates nothing in process().
   The main thread steers it (play, rate, skip, hold, seekTo) to keep the
   sound locked to the video element; the decode worker feeds it directly
   through a MessagePort, so PCM never touches the main thread.

   Timeline model: within one "generation" (a decode run started at some media
   time) frame 0 is at media time t0 and frames are contiguous. A seek that the
   ring cannot satisfy starts a new generation. Consumed frames stay in the
   ring (about 18 s of history), so small backward seeks are instant. */

const SR = 48000;
const CAP = SR * 24;      // ring capacity in frames per channel
const FADE = 1 / 192;     // 4 ms linear fade, avoids clicks on start/stop/hold
const REPORT = 2304;      // frames between position reports (~48 ms)
const GUARD = SR / 2;     // never trust the oldest 0.5 s of the ring

function limit(x) {
  const a = x < 0 ? -x : x;
  if (a <= 0.85) return x;
  const y = 0.85 + 0.15 * Math.tanh((a - 0.85) / 0.15); // soft knee, no hard clipping
  return x < 0 ? -y : y;
}

class SidecarProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.L = new Float32Array(CAP);
    this.R = new Float32Array(CAP);
    this.pcm = null;
    this.playing = false;
    this.rate = 1;
    this.gain = 0;
    this.sinceReport = 0;
    this.underruns = 0;
    this.dead = false;
    this.reset(0);
    this.port.onmessage = e => this.onControl(e.data);
  }

  reset(gen) {
    this.gen = gen;
    this.t0 = 0;
    this.w = 0;       // frames written so far (absolute within the generation)
    this.r = 0;       // read position in frames (fractional)
    this.started = false;
    this.ended = false;
    this.hold = 0;    // frames of silence still to insert
  }

  oldest() { return Math.max(0, this.w - CAP + GUARD); }

  onControl(m) {
    switch (m.type) {
      case 'port':
        this.pcm = m.port;
        this.pcm.onmessage = e => this.onPcm(e.data);
        break;
      case 'flush': if (m.gen > this.gen) this.reset(m.gen); break;   // may arrive after its first chunks
      case 'play': this.playing = !!m.on; break;
      case 'rate': this.rate = m.rate; break;
      case 'skip':
        if (this.started) this.r = Math.min(this.r + m.sec * SR, Math.max(0, this.w - 2));
        break;
      case 'hold': this.hold = Math.max(0, Math.round(m.sec * SR)); break;
      case 'seekTo':
        if (this.started) {
          const f = (m.t - this.t0) * SR;
          this.r = Math.min(Math.max(f, this.oldest()), Math.max(0, this.w - 2));
          this.hold = 0;
        }
        break;
      case 'dispose': this.dead = true; this.pcm = null; break;
    }
  }

  onPcm(m) {
    // Chunks and the flush command travel on different paths, so either may win.
    // Generations only ever increase: adopt a newer one, drop an older one.
    if (m.gen > this.gen) this.reset(m.gen);
    if (m.gen !== this.gen) return;            // stale chunk from before a seek
    if (m.type === 'end') { this.ended = true; return; }
    if (!this.started) { this.started = true; this.t0 = m.t0; this.w = 0; this.r = 0; }
    const n = m.l.length;
    let i = 0;
    while (i < n) {                            // copy, wrapping around the ring
      const idx = this.w % CAP;
      const k = Math.min(n - i, CAP - idx);
      this.L.set(m.l.subarray(i, i + k), idx);
      this.R.set(m.r.subarray(i, i + k), idx);
      this.w += k;
      i += k;
    }
    const floor = this.oldest();
    if (this.r < floor) this.r = floor;        // overwritten history: jump forward
  }

  process(_inputs, outputs) {
    if (this.dead) return false;
    const out = outputs[0];
    const oL = out[0];
    const oR = out[1] || out[0];
    const n = oL.length;
    const { L, R } = this;
    const w = this.w;
    const step = this.rate;
    const live = this.playing && this.started;
    const t0 = this.t0;
    const r0 = this.r;
    const ctxTime = currentTime;
    let r = r0;
    let g = this.gain;
    let hold = this.hold;
    let starved = false;

    for (let i = 0; i < n; i++) {
      const i0 = Math.floor(r);
      const have = this.started && i0 >= 0 && i0 + 1 < w;
      let consume = false;
      let want = 0;

      if (have) {
        if (live) {
          if (hold > 0) {
            want = 0;
            if (g > 0) consume = true;         // fade out first, then go silent
            else hold--;
          } else {
            want = 1;
            consume = true;
          }
        } else if (g > 0) {
          consume = true;                      // finish the fade-out after a pause
        }
      } else if (live && !this.ended) {
        starved = true;
      }

      let sl = 0;
      let sr = 0;
      if (consume) {
        const fr = r - i0;
        const a = i0 % CAP;
        const b = (i0 + 1) % CAP;
        sl = L[a] + (L[b] - L[a]) * fr;
        sr = R[a] + (R[b] - R[a]) * fr;
        r += step;
      }

      if (g < want) { g += FADE; if (g > want) g = want; }
      else if (g > want) { g -= FADE; if (g < want) g = want; }

      oL[i] = limit(sl * g);
      oR[i] = limit(sr * g);
    }

    this.r = r;
    this.gain = g;
    this.hold = hold;
    if (starved) this.underruns++;

    this.sinceReport += n;
    if (this.sinceReport >= REPORT) {
      this.sinceReport = 0;
      const t = this.started ? t0 + r0 / SR : 0;
      const end = this.started ? t0 + w / SR : 0;
      this.port.postMessage({
        type: 'pos', gen: this.gen, t, ctx: ctxTime,
        start: this.started ? t0 + this.oldest() / SR : 0, end,
        started: this.started, ended: this.ended, underruns: this.underruns,
      });
      // The decode worker only needs to know how much is buffered.
      this.pcm?.postMessage({ type: 'buf', gen: this.gen, t, end, started: this.started });
    }
    return true;
  }
}

registerProcessor('w2g-sidecar', SidecarProcessor);
