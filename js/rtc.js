/* One RTCPeerConnection plus a control data channel.

   - "Perfect negotiation": either side may renegotiate at any time (for
     example when the host starts streaming) without racing the other.
   - Trickle ICE: candidates are sent as they appear, so connecting does not
     wait for gathering to finish.
   - Signaling goes through `sendSignal` (the relay) until the control channel
     opens, and over the channel itself afterwards.
   - Manual mode (no relay) still works through copy/paste codes. */

import { pack, unpack, gatherComplete } from './signaling.js';
import { STREAM_MAX_BITRATE, STREAM_MIN_BITRATE, streamStartBitrate } from './config.js';

/* Opus defaults to mono-ish, low-bitrate speech. Ask for stereo music-grade
   audio. Both the offer and the answer must carry it. */
function mergeFmtp(existing) {
  const map = new Map();
  for (const part of existing.split(';')) {
    const [k, v] = part.split('=');
    if (k) map.set(k.trim(), v === undefined ? '' : v.trim());
  }
  map.set('stereo', '1');
  map.set('sprop-stereo', '1');
  map.set('maxaveragebitrate', '160000');
  map.set('useinbandfec', '1');
  return Array.from(map, ([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';');
}

export function tuneSdp(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/);
  if (!m) return sdp;
  const pt = m[1];
  const fmtp = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  if (fmtp.test(sdp)) return sdp.replace(fmtp, (_, p) => `a=fmtp:${pt} ${mergeFmtp(p)}`);
  return sdp.replace(
    new RegExp(`(a=rtpmap:${pt} opus/48000/2\\r?\\n)`),
    `$1a=fmtp:${pt} ${mergeFmtp('')}\r\n`,
  );
}

/* Seed the sender's bandwidth estimate. Chrome reads x-google-start-bitrate from
   the codec parameters of the REMOTE description (what the other side answered),
   so this is applied to incoming SDP on the side that sends video. Browsers that
   do not know the parameter ignore it. */
export function boostVideoSdp(sdp, startBps = streamStartBitrate(), minBps = STREAM_MIN_BITRATE) {
  if (!startBps) return sdp;
  const params = `x-google-start-bitrate=${Math.round(startBps / 1000)};x-google-min-bitrate=${Math.round(minBps / 1000)}`;
  const pts = [...sdp.matchAll(/a=rtpmap:(\d+) (?:VP8|VP9|H264|AV1)\/90000/g)].map(m => m[1]);
  let out = sdp;
  for (const pt of pts) {
    const fmtp = new RegExp(`(a=fmtp:${pt} )([^\\r\\n]*)`);
    if (fmtp.test(out)) {
      out = out.replace(fmtp, (m, pre, rest) => (rest.includes('x-google-start-bitrate') ? m : `${pre}${rest};${params}`));
    } else {
      out = out.replace(new RegExp(`(a=rtpmap:${pt} [^\\r\\n]*\\r?\\n)`), `$1a=fmtp:${pt} ${params}\r\n`);
    }
  }
  return out;
}

export class Link {
  /**
   * opts: { ice, polite, sendSignal(msg) }
   * handlers: onOpen(), onClose(), onData(msg), onStream(stream),
   *           onChannel(dc), onState(state), onFail()
   */
  constructor({ ice = [], polite = false, sendSignal = null, handlers = {} } = {}) {
    this.polite = polite;
    this.sendSignal = sendSignal;
    this.h = handlers;
    this.closed = false;
    this.ctl = null;
    this.remote = null;

    this._tx = { video: null, audio: null };
    this._makingOffer = false;
    this._ignoreOffer = false;
    this._pendingNeg = false;
    this._queue = Promise.resolve();
    this._cands = [];
    this._candTimer = null;
    this._remoteCands = [];
    this._discTimer = null;
    this._restarted = false;

    const pc = (this.pc = new RTCPeerConnection({ iceServers: ice, bundlePolicy: 'max-bundle' }));

    pc.onicecandidate = ev => this._localCandidate(ev.candidate);
    pc.onnegotiationneeded = () => this._negotiate();
    pc.ondatachannel = ev => this._channel(ev.channel);

    pc.ontrack = ev => {
      this.remote = ev.streams[0] || this.remote || new MediaStream();
      if (!ev.streams[0] && !this.remote.getTracks().includes(ev.track)) this.remote.addTrack(ev.track);
      // A little buffering keeps playback smooth on jittery links.
      try { ev.receiver.jitterBufferTarget = 400; } catch { /* unsupported */ }
      this.h.onStream?.(this.remote);
    };

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      this.h.onState?.(s);
      clearTimeout(this._discTimer);
      if (s === 'connected') this._restarted = false;
      if (s === 'failed') this._failed();
      if (s === 'disconnected') {
        // Usually recovers by itself. If not, the host asks for an ICE restart.
        this._discTimer = setTimeout(() => {
          if (pc.connectionState !== 'disconnected' || this.closed) return;
          if (!this.polite && !this._restarted) {
            this._restarted = true;
            try { pc.restartIce(); } catch { /* closed */ }
            this._discTimer = setTimeout(() => this._failed(), 12000);
          } else {
            this._failed();
          }
        }, 5000);
      }
    };
  }

  /** The host calls this; it creates the control channel, which triggers the offer. */
  start() {
    if (!this.polite) this._channel(this.pc.createDataChannel('ctl', { ordered: true }));
  }

  ctlOpen() { return this.ctl?.readyState === 'open'; }

  send(msg) {
    if (!this.ctlOpen()) return false;
    try { this.ctl.send(JSON.stringify(msg)); return true; } catch { return false; }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this._candTimer);
    clearTimeout(this._discTimer);
    this.h = {};
    try { this.ctl?.close(); } catch { /* already gone */ }
    try { this.pc.close(); } catch { /* already gone */ }
  }

  _failed() {
    if (this.closed) return;
    this.h.onFail?.();
  }

  /* ── channels ─────────────────────────────────────────────── */

  _channel(ch) {
    if (ch.label !== 'ctl') { this.h.onChannel?.(ch); return; }
    this.ctl = ch;
    ch.onopen = () => {
      if (this._pendingNeg) { this._pendingNeg = false; this._negotiate(); }
      this.h.onOpen?.();
    };
    ch.onclose = () => { if (!this.closed) this.h.onClose?.(); };
    ch.onmessage = ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m?.t === 'sig') this.onSignal(m.m);
      else this.h.onData?.(m);
    };
    if (ch.readyState === 'open') ch.onopen();
  }

  /* ── signaling ────────────────────────────────────────────── */

  _canSignal() { return this.ctlOpen() || !!this.sendSignal; }

  _emit(msg) {
    if (this.ctlOpen()) {
      try { this.ctl.send(JSON.stringify({ t: 'sig', m: msg })); return; } catch { /* fall through */ }
    }
    this.sendSignal?.(msg);
  }

  async _setLocal(desc) {
    const tuned = { type: desc.type, sdp: tuneSdp(desc.sdp) };
    try {
      await this.pc.setLocalDescription(tuned);
    } catch {
      await this.pc.setLocalDescription({ type: desc.type, sdp: desc.sdp });
    }
  }

  async _negotiate() {
    if (this.closed) return;
    if (!this._canSignal()) { this._pendingNeg = true; return; }
    try {
      this._makingOffer = true;
      await this._setLocal(await this.pc.createOffer());
      const d = this.pc.localDescription;
      this._emit({ description: { type: d.type, sdp: d.sdp } });
    } catch (err) {
      // State moved under us (a remote offer arrived). The browser re-fires
      // negotiationneeded once things are stable again.
      console.debug('offer skipped:', err.message);
    } finally {
      this._makingOffer = false;
    }
  }

  onSignal(msg) {
    this._queue = this._queue.then(() => this._handle(msg)).catch(err => console.warn('signal error:', err));
    return this._queue;
  }

  async _handle(msg) {
    if (this.closed || !msg) return;
    const pc = this.pc;

    if (msg.description) {
      const d = msg.description;
      const collision = d.type === 'offer' && (this._makingOffer || pc.signalingState !== 'stable');
      this._ignoreOffer = !this.polite && collision;
      if (this._ignoreOffer) return;

      // We are the one sending video: seed our bandwidth estimate from the answer.
      const remote = this._tx.video && d.sdp ? { type: d.type, sdp: boostVideoSdp(d.sdp) } : d;
      try {
        await pc.setRemoteDescription(remote);
      } catch (err) {
        if (remote === d) throw err;
        await pc.setRemoteDescription(d);   // the tweak must never break a connection
      }
      await this._flushRemote();
      if (d.type === 'offer') {
        await this._setLocal(await pc.createAnswer());
        const a = pc.localDescription;
        this._emit({ description: { type: a.type, sdp: a.sdp } });
      }
    }

    const list = msg.candidates || (msg.candidate ? [msg.candidate] : []);
    for (const c of list) {
      if (!pc.remoteDescription) { this._remoteCands.push(c); continue; }
      try { await pc.addIceCandidate(c); }
      catch (err) { if (!this._ignoreOffer) console.warn('candidate rejected:', err.message); }
    }
  }

  async _flushRemote() {
    const list = this._remoteCands.splice(0);
    for (const c of list) {
      try { await this.pc.addIceCandidate(c); } catch { /* stale */ }
    }
  }

  _localCandidate(candidate) {
    if (!candidate) { this._flushLocal(); return; }
    this._cands.push(candidate.toJSON());
    if (this._candTimer) return;
    // Over the relay, batch candidates (rate limits). Over the channel, send now.
    this._candTimer = setTimeout(() => this._flushLocal(), this.ctlOpen() ? 0 : 250);
  }

  _flushLocal() {
    clearTimeout(this._candTimer);
    this._candTimer = null;
    if (!this._cands.length || this.closed) return;
    const candidates = this._cands.splice(0);
    if (this._canSignal()) this._emit({ candidates });
  }

  /* ── manual (copy/paste) signaling ────────────────────────── */

  async manualOffer() {
    this._channel(this.pc.createDataChannel('ctl', { ordered: true }));
    await this._setLocal(await this.pc.createOffer());
    this._pendingNeg = false;
    await gatherComplete(this.pc, 7000);
    return pack(this.pc.localDescription);
  }

  async manualAccept(code) {
    const d = await unpack(code);
    if (d.type !== 'answer') throw new Error('that is an invite code; paste the reply code here');
    await this.pc.setRemoteDescription(d);
  }

  async manualAnswer(code) {
    const d = await unpack(code);
    if (d.type !== 'offer') throw new Error('that is a reply code; paste an invite code');
    await this.pc.setRemoteDescription(d);
    await this._setLocal(await this.pc.createAnswer());
    await gatherComplete(this.pc, 7000);
    return pack(this.pc.localDescription);
  }

  /* ── media ────────────────────────────────────────────────── */

  async setStream(stream) {
    const v = stream.getVideoTracks()[0] || null;
    const a = stream.getAudioTracks()[0] || null;
    await this._attach('video', v, stream);
    await this._attach('audio', a, stream);
    if (v) { try { v.contentHint = 'motion'; } catch { /* unsupported */ } }
    await this._capBitrate();
  }

  /** Tracks currently feeding the senders (null when not attached yet). */
  senderTracks() {
    return {
      video: this._tx.video?.sender?.track || null,
      audio: this._tx.audio?.sender?.track || null,
    };
  }

  async removeStream() {
    for (const kind of ['video', 'audio']) {
      const tx = this._tx[kind];
      if (!tx) continue;
      try {
        await tx.sender.replaceTrack(null);
        if (tx.direction !== 'inactive') tx.direction = 'inactive';
      } catch { /* closing */ }
    }
  }

  async _attach(kind, track, stream) {
    let tx = this._tx[kind];
    if (!track) {
      if (tx) { await tx.sender.replaceTrack(null); tx.direction = 'inactive'; }
      return;
    }
    if (!tx) {
      this._tx[kind] = this.pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      return;
    }
    await tx.sender.replaceTrack(track);
    if (tx.direction !== 'sendonly') tx.direction = 'sendonly';
  }

  async _capBitrate() {
    const sender = this._tx.video?.sender;
    if (!sender) return;
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = STREAM_MAX_BITRATE;
      await sender.setParameters(p);
    } catch { /* browser keeps its default */ }
  }

  /** 'direct' or 'relayed', plus round-trip time in ms. */
  async getPath() {
    try {
      const stats = await this.pc.getStats();
      const byId = new Map();
      stats.forEach(r => byId.set(r.id, r));
      let pair = null;
      stats.forEach(r => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId);
      });
      if (!pair) {
        stats.forEach(r => {
          if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
        });
      }
      if (!pair) return null;
      const l = byId.get(pair.localCandidateId);
      const r = byId.get(pair.remoteCandidateId);
      const relayed = l?.candidateType === 'relay' || r?.candidateType === 'relay';
      const rtt = pair.currentRoundTripTime ? Math.round(pair.currentRoundTripTime * 1000) : null;
      return { path: relayed ? 'relayed' : 'direct', rtt };
    } catch {
      return null;
    }
  }
}
