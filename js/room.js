/* The room: who is connected, what everyone is watching, and how.

   Star topology. The host owns the video and is the source of truth for
   playback. Guests pick how they watch (pull model):

     local   – they open their own copy of the file; playback is synced
     stream  – the host streams the live video to them
     file    – the host sends them the file, then it plays locally like "local"

   Anyone can press play/pause/seek: guests send a command to the host, the
   host applies it and broadcasts the new state to everybody. */

import { Emitter, clean, clamp, randomId, sleep, colorIndex, catIndex } from './util.js';
import { Relay } from './relay.js';
import { Link } from './rtc.js';
import { fingerprint, Follower, seekVideo } from './player.js';
import { sendFile, receiveFile } from './transfer.js';
import { MAX_GUESTS, loadIceServers } from './config.js';

const HOST = 'host';

export class Room extends Emitter {
  /** opts: { role: 'host' | 'guest', roomId, name, pid?, player, relay? } */
  constructor({ role, roomId, name, pid, player, relay }) {
    super();
    this.relayBase = relay || '';
    this.role = role;
    this.roomId = roomId;
    this.name = name;
    this.pid = role === 'host' ? HOST : (pid || randomId(8));
    this.color = this.colorFor(this.pid);
    this.cat = this.catFor(this.pid);
    this.player = player;

    this.relay = null;
    this.ice = [];
    this.closed = false;
    this.status = { state: 'idle', text: '' };

    this.meta = null;            // the host's current video descriptor
    this.peers = new Map();      // host: pid -> peer
    this.members = [];

    // guest
    this.link = null;
    this.connected = false;
    this.mode = 'none';          // none | local | stream | file
    this.verified = null;        // local copy matches the host's file?
    this.localFile = null;
    this.localFp = '';
    this.transfer = null;        // { name, got, total }
    this.remoteStream = null;
    this.hostName = '';
    this.hostState = null;
    this._stateAt = 0;
    this.rtt = null;
    this.hostClosed = false;
    this.manual = false;
    this._loopId = 0;
    this._linkAt = 0;
    this._rxChannel = null;
    this._timers = [];

    // host
    this.file = null;
    this._hb = null;
    this.guestControl = true;    // may guests play/pause/seek?
    this.canControl = true;      // guest: what the host allows

    this.follower = new Follower(player.video, {
      onBlocked: () => this.emit('blocked'),
      file: () => this.player.file,
    });
  }

  get isHost() { return this.role === 'host'; }

  /** Same room id + person id always maps to the same colour and cat. */
  colorFor(pid) { return colorIndex(this.roomId, pid); }
  catFor(pid) { return catIndex(this.roomId, pid); }

  _status(state, text = '') {
    this.status = { state, text };
    this.emit('status', this.status);
  }

  _notice(text, kind = '') { this.emit('notice', text, kind); }

  _system(text) { this.emit('chat', { system: true, text, ts: Date.now() }); }

  async _openRelay() {
    this.ice = await loadIceServers();
    const relay = new Relay(this.roomId, this.relayBase || undefined);
    relay.on({
      onMessage: m => this._onRelay(m),
      onState: s => this.emit('relay', s),
    });
    try {
      await relay.connect();
      this.relay = relay;
      this.emit('relay', 'open');
      return true;
    } catch (err) {
      relay.close();
      this.relay = null;
      this.emit('relay', 'down', err.message);
      return false;
    }
  }

  _sig(to, m) {
    return this.relay?.send({ t: 'sig', from: this.pid, to, m }).catch(() => {});
  }

  /* ═══ host ═══════════════════════════════════════════════════ */

  async openHost() {
    this._status('connecting', 'opening room…');
    const ok = await this._openRelay();
    if (this.closed) return;
    if (ok) {
      this._status('waiting', 'waiting for guests');
    } else {
      this._status('waiting', 'invite link unavailable, use manual codes');
    }

    const v = this.player.video;
    for (const ev of ['play', 'pause', 'seeked', 'ended']) {
      v.addEventListener(ev, () => this._broadcastState());
    }
    this.player.onTrackChange = () => this._checkAudio();   // re-attach the moment the sidecar's track appears
    this._timers.push(setInterval(() => this._checkAudio(), 1500));
    this._hb = setInterval(() => this._broadcastState(), 2000);
    this._timers.push(setInterval(() => this._pollPaths(), 8000));
  }

  _onRelay(msg) {
    if (!msg || msg.from === this.pid) return;
    if (this.closed) {
      // A guest may still be joining when the host leaves. Answer their
      // repeated "join" messages so they do not retry in a dead room.
      if (this.isHost && msg.t === 'join') {
        this.relay?.send({ t: 'closed', from: HOST, to: msg.from }).catch(() => {});
      }
      return;
    }
    if (msg.to && msg.to !== this.pid) return;
    if (this.isHost) this._hostRelay(msg);
    else this._guestRelay(msg);
  }

  _hostRelay(msg) {
    const pid = String(msg.from || '');
    if (msg.t === 'join') {
      const old = this.peers.get(pid);
      // The guest repeats "join" until it hears back; do not restart a fresh attempt.
      if (old && old.status === 'connecting' && Date.now() - old.born < 12000) return;
      if (old) this._dropPeer(pid, old, { quiet: true });
      if (this.peers.size >= MAX_GUESTS) {
        this.relay?.send({ t: 'full', from: HOST, to: pid }).catch(() => {});
        return;
      }
      this._makePeer(pid, clean(msg.name, 24), true).link.start();
    } else if (msg.t === 'sig') {
      this.peers.get(pid)?.link.onSignal(msg.m);
    } else if (msg.t === 'bye') {
      const p = this.peers.get(pid);
      if (p) this._dropPeer(pid, p);
    }
  }

  _makePeer(pid, name, viaRelay) {
    const peer = {
      pid, name: name || 'guest', link: null, mode: 'none', status: 'connecting',
      path: null, rtt: null, transfer: null, joined: false, born: Date.now(), timer: null,
    };
    peer.link = new Link({
      ice: this.ice,
      polite: false,
      sendSignal: viaRelay ? m => this._sig(pid, m) : null,
      handlers: {
        onOpen: () => this._hostOpen(peer),
        onClose: () => this._dropPeer(pid, peer),
        onFail: () => this._dropPeer(pid, peer),
        onData: m => this._hostData(peer, m),
      },
    });
    peer.timer = setTimeout(
      () => { if (peer.status !== 'connected') this._dropPeer(pid, peer, { quiet: true }); },
      viaRelay ? 40000 : 10 * 60000,
    );
    this.peers.set(pid, peer);
    this._emitPeers();
    return peer;
  }

  _dropPeer(pid, peer, { quiet = false } = {}) {
    if (this.peers.get(pid) !== peer) return;
    clearTimeout(peer.timer);
    this._cancelTransfer(peer);
    this.peers.delete(pid);
    peer.link.close();
    if (!quiet && peer.joined) this._system(`${peer.name} left`);
    this._broadcastMembers();
    this._emitPeers();
    this._hostStatus();
  }

  _hostOpen(peer) {
    clearTimeout(peer.timer);
    peer.status = 'connected';
    peer.link.send({ t: 'hello', name: this.name, role: 'host' });
    peer.link.send({ t: 'meta', meta: this.meta });
    peer.link.send({ t: 'perm', control: this.guestControl });
    this._sendState(peer);
    this._pollPaths();
    this._emitPeers();
    this._hostStatus();
  }

  _hostStatus() {
    const n = this._connected().length;
    if (n) this._status('connected', n === 1 ? '1 guest' : `${n} guests`);
    else this._status('waiting', 'waiting for guests');
  }

  _connected() {
    return [...this.peers.values()].filter(p => p.status === 'connected');
  }

  _emitPeers() {
    this.emit('peers', [...this.peers.values()].map(p => ({
      pid: p.pid, name: p.name, color: this.colorFor(p.pid), cat: this.catFor(p.pid),
      status: p.status, mode: p.mode,
      path: p.path, rtt: p.rtt,
      transfer: p.transfer ? { done: p.transfer.done, total: p.transfer.total } : null,
    })));
  }

  _broadcast(msg, except = null) {
    for (const p of this._connected()) if (p !== except) p.link.send(msg);
  }

  _broadcastMembers() {
    const list = [
      { pid: this.pid, name: this.name, color: this.color, cat: this.cat, host: true },
      ...this._connected().map(p => ({ pid: p.pid, name: p.name, color: this.colorFor(p.pid), cat: this.catFor(p.pid) })),
    ];
    this.members = list;
    this._broadcast({ t: 'members', list });
    this.emit('members', list);
  }

  _stateMsg() {
    const s = this.player.snapshot();
    return { t: 'state', playing: s.playing, time: s.time, dur: s.dur };
  }

  _sendState(peer) { if (this.meta) peer.link.send(this._stateMsg()); }

  _broadcastState() {
    if (!this.meta || !this.peers.size) return;
    this._broadcast(this._stateMsg());
  }

  _hostData(peer, m) {
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'hello':
        peer.name = clean(m.name, 24) || 'guest';
        if (!peer.joined) { peer.joined = true; this._system(`${peer.name} joined`); }
        this._broadcastMembers();
        this._emitPeers();
        break;
      case 'chat': {
        const text = clean(m.text, 2000);
        if (!text) return;
        const msg = { name: peer.name, color: this.colorFor(peer.pid), cat: this.catFor(peer.pid), text, ts: Date.now() };
        this.emit('chat', msg);
        this._broadcast({ t: 'chat', ...msg }, peer);
        break;
      }
      case 'cmd': if (this.guestControl) this._applyCmd(m.a, m.time); break;
      case 'want': this._hostWant(peer, m); break;
      case 'ping': peer.link.send({ t: 'pong', ts: m.ts }); break;
      case 'bye': this._dropPeer(peer.pid, peer); break;
    }
  }

  _applyCmd(a, time) {
    const v = this.player.video;
    if (!this.player.loaded) return;
    if (a === 'play') v.play().catch(() => this.emit('blocked'));
    else if (a === 'pause') v.pause();
    else if (a === 'seek' && Number.isFinite(Number(time))) {
      seekVideo(v, clamp(Number(time), 0, Number.isFinite(v.duration) ? v.duration : 0), this.player.file);
    }
  }

  async _hostWant(peer, m) {
    const mode = ['local', 'stream', 'file'].includes(m.mode) ? m.mode : 'none';
    if (mode !== 'none' && !this.file) return;
    this._cancelTransfer(peer);
    try {
      if (mode === 'stream') {
        peer.mode = 'stream';
        await peer.link.setStream(this.player.capture());
      } else {
        await peer.link.removeStream();
        peer.mode = mode;
        if (mode === 'file') this._startSend(peer);
      }
    } catch (err) {
      peer.mode = 'none';
      this._notice(`${peer.name}: ${err.message}`, 'err');
    }
    this._sendState(peer);
    this._emitPeers();
  }

  _startSend(peer) {
    const tid = randomId(6);
    const file = this.file;
    const job = sendFile(peer.link.pc, tid, file, {
      onProgress: (done, total) => {
        if (peer.transfer) { peer.transfer.done = done; peer.transfer.total = total; this._emitPeers(); }
      },
    });
    peer.transfer = { cancel: job.cancel, done: 0, total: file.size };
    job.done
      .then(() => { peer.transfer = null; this._emitPeers(); this._system(`${peer.name} finished downloading`); })
      .catch(err => {
        peer.transfer = null;
        this._emitPeers();
        if (err.message !== 'cancelled' && !this.closed) this._system(`Send to ${peer.name} failed: ${err.message}`);
      });
  }

  _cancelTransfer(peer) {
    if (!peer.transfer) return;
    try { peer.transfer.cancel(); } catch { /* already finished */ }
    peer.transfer = null;
  }

  /** Capture tracks appear only after playback starts, and some MKV audio
      codecs (AC3/DTS/FLAC) are not decoded by browsers at all. */
  _checkAudio() {
    if (!this.isHost || !this.file || !this.player.canCapture || this.closed) return;
    let stream;
    try { stream = this.player.capture(); } catch { return; }

    // A guest may pick "live stream" before the host presses play. The first
    // capture has no tracks yet, so attach them as soon as they appear.
    for (const peer of this.peers.values()) {
      if (peer.mode !== 'stream' || peer.status !== 'connected') continue;
      const attached = peer.link.senderTracks();
      const wantVideo = stream.getVideoTracks()[0] || null;
      const wantAudio = stream.getAudioTracks()[0] || null;
      if (attached.video === wantVideo && attached.audio === wantAudio) continue;
      peer.link.setStream(stream).catch(err => this._notice(`${peer.name}: ${err.message}`, 'err'));
    }

    if (this.player.video.paused || this.player.video.currentTime < 0.2) return;

    // The audio sidecar may still be reading the file's tracks or loading its decoder.
    const audio = this.player.audioState;
    if (audio.status === 'probing' || audio.status === 'loading') return;
    if (audio.status === 'unsupported' || audio.status === 'error') {
      if (this.meta && this.meta.hasAudio !== false) {
        this.meta = { ...this.meta, hasAudio: false };
        this._broadcast({ t: 'meta', meta: this.meta });
        this.emit('meta', this.meta);
        this._notice(audio.message || 'No audio could be decoded from this file.', 'warn');
      }
      return;
    }
    const decoded = this.player.decodedAudio;
    const has = stream.getAudioTracks().length > 0 || (decoded !== null && decoded > 0);
    if (!this.meta || this.meta.hasAudio === has) return;
    this.meta = { ...this.meta, hasAudio: has };
    this._broadcast({ t: 'meta', meta: this.meta });
    this.emit('meta', this.meta);
    if (!has) {
      this._notice('No audio in this browser.', 'warn');
    }
  }

  /** Host picks (or changes) the video. */
  async setVideo(file) {
    const info = await this.player.load(file);
    const fp = await fingerprint(file);
    this.file = file;
    this.meta = {
      name: info.name, size: info.size, dur: info.duration, fp,
      mime: info.mime, canStream: this.player.canCapture, hasAudio: null,
    };

    for (const peer of this.peers.values()) {
      this._cancelTransfer(peer);
      if (peer.mode === 'stream' && peer.status === 'connected') {
        try { await peer.link.setStream(this.player.capture()); } catch { peer.mode = 'none'; }
      } else {
        peer.mode = 'none';
      }
    }
    this._broadcast({ t: 'meta', meta: this.meta });
    this._broadcastState();
    this.emit('meta', this.meta);
    this._emitPeers();
    return info;
  }

  setGuestControl(on) {
    this.guestControl = !!on;
    this._broadcast({ t: 'perm', control: this.guestControl });
    this._system(on ? 'Everyone can control' : 'Host-only controls');
  }

  kick(pid) {
    const peer = this.peers.get(pid);
    if (!peer) return;
    peer.link.send({ t: 'kicked' });
    setTimeout(() => this._dropPeer(pid, peer), 120);
  }

  /* manual (copy/paste) guests, for when the relay is unreachable */

  async manualOffer() {
    const pid = `m-${randomId(5)}`;
    const peer = this._makePeer(pid, 'guest', false);
    try {
      return { pid, code: await peer.link.manualOffer() };
    } catch (err) {
      this._dropPeer(pid, peer, { quiet: true });
      throw err;
    }
  }

  async manualAccept(pid, code) {
    const peer = this.peers.get(pid);
    if (!peer) throw new Error('that invite expired, generate a new one');
    await peer.link.manualAccept(code);
  }

  async _pollPaths() {
    for (const p of this._connected()) {
      const info = await p.link.getPath();
      if (info) { p.path = info.path; p.rtt = info.rtt; }
    }
    this._emitPeers();
  }

  /* ═══ guest ══════════════════════════════════════════════════ */

  async openGuest() {
    this._status('connecting', 'looking for the host…');
    const ok = await this._openRelay();
    if (this.closed) return;
    if (!ok) {
      this._status('error', 'cannot reach the invite relay');
      return;
    }
    this._joinLoop();
  }

  /** Join with a pasted manual code. Returns the reply code to send back. */
  async openManual(code) {
    this.manual = true;
    this.ice = await loadIceServers();
    this._makeGuestLink(null);
    this._status('waiting', 'send the reply code to the host');
    try {
      return await this.link.manualAnswer(code);
    } catch (err) {
      this._resetLink();
      throw err;
    }
  }

  async _joinLoop() {
    const id = ++this._loopId;
    let wait = 3000;
    while (!this.closed && id === this._loopId && !this.connected && !this.hostClosed && !this.manual) {
      if (this.link && Date.now() - this._linkAt > 30000) this._resetLink();
      if (!this.link) {
        this._status('connecting', 'looking for the host…');
        this.relay?.send({ t: 'join', from: this.pid, to: HOST, name: this.name }).catch(() => {});
      }
      await sleep(wait);
      wait = Math.min(wait * 1.4, 12000);
    }
  }

  _guestRelay(msg) {
    if (msg.t === 'sig' && msg.from === HOST) {
      if (!this.link) this._makeGuestLink(m => this._sig(HOST, m));
      this.link.onSignal(msg.m);
    } else if (msg.t === 'full') {
      this._loopId++;
      this._status('error', 'this room is full');
    } else if (msg.t === 'closed' && msg.from === HOST) {
      this.hostClosed = true;
      this._loopId++;
      try { this.link?.close(); } catch { /* already closed */ }
      this.link = null;
      this._status('error', 'the host ended the room');
    }
  }

  _makeGuestLink(sendSignal) {
    this._linkAt = Date.now();
    this._status('connecting', 'connecting…');
    this.link = new Link({
      ice: this.ice,
      polite: true,
      sendSignal,
      handlers: {
        onOpen: () => this._guestOpen(),
        onClose: () => this._guestLost(),
        onFail: () => this._guestLost(),
        onData: m => this._guestData(m),
        onStream: s => this._onRemoteStream(s),
        onChannel: ch => this._onChannel(ch),
      },
    });
    return this.link;
  }

  _resetLink() {
    this.link?.close();
    this.link = null;
    this.connected = false;
    this._clearTimers();
  }

  _clearTimers() {
    for (const t of this._timers) clearInterval(t);
    this._timers = [];
  }

  _guestOpen() {
    this.connected = true;
    this._loopId++;
    this._status('connected', 'connected');
    this._send({ t: 'hello', name: this.name });

    this._timers.push(setInterval(() => this._send({ t: 'ping', ts: performance.now() }), 3000));
    this._timers.push(setInterval(async () => {
      const info = await this.link?.getPath();
      if (info) this.emit('path', info);
    }, 8000));
    this._send({ t: 'ping', ts: performance.now() });

    // Coming back after a drop: ask the host for the same source again.
    if (this.mode === 'stream') this._send({ t: 'want', mode: 'stream' });
    else if (this.mode === 'local' && this.localFp) this._send({ t: 'want', mode: 'local', fp: this.localFp });
    else if (this.mode === 'file') this._send({ t: 'want', mode: 'file' });
  }

  _guestLost() {
    if (this.closed || this.hostClosed) return;
    const wasConnected = this.connected;
    this._resetLink();
    if (this.manual) {
      this._status('error', 'disconnected, ask the host for a new code');
      return;
    }
    if (wasConnected) this._notice('Reconnecting…', 'warn');
    this._status('connecting', 'reconnecting…');
    this._joinLoop();
  }

  _send(msg) { return this.link?.send(msg) ?? false; }

  _guestData(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'hello': this.hostName = clean(m.name, 24); this.emit('hostname', this.hostName); break;
      case 'meta': this._onMeta(m.meta && typeof m.meta === 'object' ? m.meta : null); break;
      case 'state':
        this.hostState = { playing: !!m.playing, time: Number(m.time) || 0, dur: Number(m.dur) || 0 };
        this._stateAt = performance.now();
        if (this.mode === 'local') this.follower.apply(this.hostState, (this.rtt || 0) / 2000);
        this.emit('playstate', this.hostState);
        break;
      case 'chat': {
        const text = clean(m.text, 2000);
        if (text) this.emit('chat', {
          name: clean(m.name, 24) || 'someone', color: m.color, cat: m.cat,
          text, ts: Number(m.ts) || Date.now(),
        });
        break;
      }
      case 'members':
        if (Array.isArray(m.list)) {
          this.members = m.list.slice(0, 20).map(x => {
            const pid = String(x?.pid || '');
            return {
              pid, name: clean(x?.name, 24),
              color: Number.isInteger(x?.color) ? x.color : colorIndex(this.roomId, pid),
              cat: Number.isInteger(x?.cat) ? x.cat : catIndex(this.roomId, pid),
              host: !!x?.host,
            };
          });
          this.emit('members', this.members);
        }
        break;
      case 'pong': {
        const rtt = performance.now() - Number(m.ts);
        if (rtt >= 0 && rtt < 10000) this.rtt = this.rtt == null ? rtt : this.rtt * 0.7 + rtt * 0.3;
        break;
      }
      case 'perm':
        this.canControl = m.control !== false;
        this.emit('perm', this.canControl);
        break;
      case 'kicked':
        this.hostClosed = true;
        this._status('error', 'you were removed from the room');
        break;
      case 'closed':
        this.hostClosed = true;
        this._status('error', 'the host ended the room');
        break;
    }
  }

  _onMeta(meta) {
    const prev = this.meta;
    this.meta = meta;
    const changed = !meta || !prev || prev.fp !== meta.fp;

    if (changed) {
      if (!meta) {
        this._dropSource();
      } else if (this.mode === 'file') {
        this._abortReceive();
        this.mode = 'none';
      } else if (this.mode === 'local') {
        if (this.localFp === meta.fp) this.verified = true;
        else if (this.verified === true) this._dropSource();   // host switched videos
        else this.verified = false;                            // we had picked ahead of time
      }
    }
    this.emit('meta', meta);
    this._emitSource();
  }

  _onRemoteStream(stream) {
    this.remoteStream = stream;
    if (this.mode === 'stream') this.emit('stream', stream);
  }

  _onChannel(ch) {
    if (!ch.label.startsWith('file:') || this.mode !== 'file') { try { ch.close(); } catch { /* ignore */ } return; }
    this._rxChannel = ch;
    receiveFile(ch, {
      onStart: h => { this.transfer = { name: h.name, got: 0, total: h.size }; this._emitSource(); },
      onProgress: (got, total) => {
        if (this.transfer) { this.transfer.got = got; this.transfer.total = total; this._emitSource(); }
      },
      onDone: async file => {
        this._rxChannel = null;
        this.transfer = null;
        try { await this.chooseLocalFile(file); }
        catch (err) { this.mode = 'none'; this._notice(err.message, 'err'); this._emitSource(); }
      },
      onError: err => {
        this._rxChannel = null;
        this.transfer = null;
        if (this.mode === 'file') {
          this.mode = 'none';
          this._notice(`Download stopped: ${err.message}`, 'err');
        }
        this._emitSource();
      },
    });
  }

  _abortReceive() {
    const ch = this._rxChannel;
    this._rxChannel = null;
    this.transfer = null;
    if (!ch) return;
    ch.onclose = null;
    ch.onerror = null;
    ch.onmessage = null;
    try { ch.close(); } catch { /* already closed */ }
  }

  _dropSource() {
    this._abortReceive();
    this.follower.stop();
    if (this.mode === 'local' || this.mode === 'file') this.player.release();
    this.localFile = null;
    this.localFp = '';
    this.verified = null;
    this.mode = 'none';
    this.emit('stream', null);
  }

  _emitSource() {
    this.emit('source', {
      mode: this.mode, verified: this.verified, transfer: this.transfer ? { ...this.transfer } : null,
      meta: this.meta,
    });
  }

  /* guest: choose how to watch */

  async chooseLocalFile(file) {
    this._abortReceive();
    this.emit('stream', null);
    this.follower.stop();
    await this.player.load(file);
    const fp = await fingerprint(file);

    this.localFile = file;
    this.localFp = fp;
    this.mode = 'local';
    this.verified = this.meta ? this.meta.fp === fp : null;
    this.follower.start();
    this._send({ t: 'want', mode: 'local', fp });
    if (this.hostState) this.follower.apply(this.hostState, (this.rtt || 0) / 2000);
    this._emitSource();
    if (this.verified === false) {
      this._notice('Different file — sync may be off.', 'warn');
    }
  }

  watchStream() {
    if (!this.meta?.canStream) {
      this._notice('This browser can’t stream video.', 'warn');
      return;
    }
    this._abortReceive();
    this.follower.stop();
    this.player.release();
    this.localFile = null;
    this.localFp = '';
    this.verified = null;
    this.mode = 'stream';
    this._send({ t: 'want', mode: 'stream' });
    if (this.remoteStream) this.emit('stream', this.remoteStream);
    this._emitSource();
  }

  requestFile() {
    if (!this.meta) return;
    this._abortReceive();
    this.follower.stop();
    this.player.release();
    this.emit('stream', null);
    this.localFile = null;
    this.localFp = '';
    this.verified = null;
    this.mode = 'file';
    this.transfer = { name: this.meta.name, got: 0, total: this.meta.size };
    this._send({ t: 'want', mode: 'file' });
    this._emitSource();
  }

  cancelSource() {
    this._send({ t: 'want', mode: 'none' });
    this._dropSource();
    this._emitSource();
  }

  /* ═══ both ═══════════════════════════════════════════════════ */

  chat(text) {
    text = clean(text, 2000);
    if (!text) return false;
    const msg = { name: this.name, color: this.color, cat: this.cat, text, ts: Date.now() };
    if (this.isHost) {
      this._broadcast({ t: 'chat', ...msg });
    } else if (!this._send({ t: 'chat', ...msg })) {
      return false;
    }
    this.emit('chat', { ...msg, self: true });
    return true;
  }

  command(a, time) {
    if (this.isHost) { this._applyCmd(a, time); return; }
    if (!this.canControl) { this._notice('Host disabled playback control.', 'warn'); return; }
    this._send({ t: 'cmd', a, time });
  }

  /** Where playback is right now, as everyone should see it. */
  clock() {
    if (this.isHost) return this.player.snapshot();
    const s = this.hostState;
    if (!s) return { playing: false, time: 0, dur: this.meta?.dur || 0 };
    const extra = s.playing ? (performance.now() - this._stateAt) / 1000 : 0;
    return { playing: s.playing, time: Math.min(s.time + extra, s.dur || Infinity), dur: s.dur };
  }

  leave() {
    if (this.closed) return;
    this.closed = true;
    this._loopId++;
    clearInterval(this._hb);
    this._clearTimers();
    this.follower.stop();
    this._abortReceive();

    if (this.isHost) {
      this._broadcast({ t: 'closed' });
      this.relay?.send({ t: 'closed', from: HOST }).catch(() => {});
      const peers = [...this.peers.values()];
      setTimeout(() => peers.forEach(p => p.link.close()), 200);
    } else {
      this._send({ t: 'bye' });
      const link = this.link;
      setTimeout(() => link?.close(), 100);
      this.relay?.send({ t: 'bye', from: this.pid, to: HOST }).catch(() => {});
    }
    // Keep listening briefly so a guest still joining gets the close notice.
    setTimeout(() => this.relay?.close(), this.isHost ? 10000 : 400);
  }
}
