/* Handshake relay. Two browsers use it only to swap a few small, encrypted
   connection messages; video, chat and sync never touch it.

   - The topic name is a hash of the room id, so the relay never sees the id.
   - Every message is deflated and AES-GCM encrypted with a key derived from
     the room id, so the relay cannot read it.
   - Works with any ntfy-compatible server. ntfy caps messages at 4096 bytes,
     so long payloads are split into parts. */

import { relayUrl } from './config.js';
import { b64u, unb64u, hex, sha256, sleep, randomId } from './util.js';

const MAX_PART = 3200;
const enc = new TextEncoder();
const dec = new TextDecoder();
const CAN_ZIP = typeof CompressionStream !== 'undefined';

async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

async function deriveRoom(roomId) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('this page needs https (or localhost) for encryption');
  }
  const topic = 'w2g' + hex(await sha256('w2g-topic:' + roomId)).slice(0, 40);
  const key = await crypto.subtle.importKey(
    'raw', await sha256('w2g-key:' + roomId), 'AES-GCM', false, ['encrypt', 'decrypt'],
  );
  return { topic, key };
}

async function seal(obj, key) {
  let data = enc.encode(JSON.stringify(obj));
  let flag = 0;
  if (CAN_ZIP && data.length > 200) {
    data = await pipe(data, new CompressionStream('deflate-raw'));
    flag = 1;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  const out = new Uint8Array(13 + ct.length);
  out[0] = flag;
  out.set(iv, 1);
  out.set(ct, 13);
  return b64u(out);
}

async function unseal(text, key) {
  const raw = unb64u(text);
  let data = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(1, 13) }, key, raw.slice(13)),
  );
  if (raw[0] === 1) data = await pipe(data, new DecompressionStream('deflate-raw'));
  return JSON.parse(dec.decode(data));
}

export class Relay {
  constructor(roomId, base) {
    this.roomId = roomId;
    this.base = (base || relayUrl()).replace(/\/+$/, '');
    this.h = {};
    this.closed = false;
    this.es = null;
    this.lastId = '';
    this.retry = 0;
    this.seen = new Set();
    this.parts = new Map();
    this._rx = Promise.resolve();
    this._tx = Promise.resolve();
    this._lastEvent = 0;
    this._watch = null;
    this._reconnectTimer = null;
  }

  /** handlers: onMessage(obj), onState('open' | 'reconnecting') */
  on(handlers) { Object.assign(this.h, handlers); return this; }

  async connect(timeout = 9000) {
    const { topic, key } = await deriveRoom(this.roomId);
    this.topic = topic;
    this.key = key;
    await this._open(true, timeout);
    // SSE goes quiet without a keepalive when a connection silently dies.
    this._watch = setInterval(() => {
      if (!this.closed && Date.now() - this._lastEvent > 75000) this._drop();
    }, 15000);
  }

  _open(first, timeout) {
    return new Promise((resolve, reject) => {
      const since = this.lastId ? `?since=${encodeURIComponent(this.lastId)}` : '';
      const es = new EventSource(`${this.base}/${this.topic}/sse${since}`);
      this.es = es;
      let settled = false;
      let timer = null;

      const ok = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.retry = 0;
        this._lastEvent = Date.now();
        this.h.onState?.('open');
        resolve();
      };
      const bad = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      if (first) {
        timer = setTimeout(() => { es.close(); bad(new Error('relay timed out')); }, timeout);
      }

      // ntfy sends a named "open" event; the DOM "open" event has no data.
      es.addEventListener('open', ev => {
        if (ev.data !== undefined) ok();
        else setTimeout(ok, 1200);
      });
      es.addEventListener('keepalive', () => { this._lastEvent = Date.now(); });
      es.onmessage = ev => this._onEvent(ev.data);
      es.onerror = () => {
        if (this.closed || es !== this.es) return;
        es.close();
        if (first && !settled) { bad(new Error('cannot reach the relay')); return; }
        this._reconnect();
      };
    });
  }

  _drop() {
    if (this.closed) return;
    try { this.es?.close(); } catch { /* already closed */ }
    this._reconnect();
  }

  _reconnect() {
    if (this.closed || this._reconnectTimer) return;
    this.h.onState?.('reconnecting');
    const wait = Math.min(15000, 1000 * 2 ** this.retry++);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.closed) this._open(false).catch(() => {});
    }, wait);
  }

  _onEvent(data) {
    this._lastEvent = Date.now();
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.event !== 'message' || !m.message) return;
    if (this.seen.has(m.id)) return;
    this.seen.add(m.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
    this.lastId = m.id;
    this._rx = this._rx.then(() => this._decode(m.message)).catch(() => { /* not ours */ });
  }

  async _decode(text) {
    let body;
    if (text.startsWith('m.')) {
      body = text.slice(2);
    } else if (text.startsWith('c.')) {
      const [, mid, i, n, part] = text.split('.');
      const entry = this.parts.get(mid) || { n: Number(n), got: new Map(), t: Date.now() };
      entry.got.set(Number(i), part);
      this.parts.set(mid, entry);
      for (const [k, v] of this.parts) if (Date.now() - v.t > 60000) this.parts.delete(k);
      if (entry.got.size < entry.n) return;
      this.parts.delete(mid);
      body = Array.from({ length: entry.n }, (_, k) => entry.got.get(k)).join('');
    } else {
      return;
    }
    const obj = await unseal(body, this.key);
    this.h.onMessage?.(obj);
  }

  /** Messages go out one at a time so they arrive in order. */
  send(obj) {
    const job = this._tx.then(() => this._post(obj));
    this._tx = job.catch(() => {});
    return job;
  }

  async _post(obj) {
    const body = await seal(obj, this.key);
    let pieces = ['m.' + body];
    if (body.length > MAX_PART) {
      const mid = randomId(6);
      const n = Math.ceil(body.length / MAX_PART);
      pieces = Array.from({ length: n }, (_, i) =>
        `c.${mid}.${i}.${n}.${body.slice(i * MAX_PART, (i + 1) * MAX_PART)}`);
    }
    for (const piece of pieces) await this._postRaw(piece);
  }

  async _postRaw(text, attempt = 0) {
    try {
      // Plain text body, no custom headers: a "simple" request, so no CORS preflight.
      const res = await fetch(`${this.base}/${this.topic}`, { method: 'POST', body: text });
      if (res.status === 429) throw Object.assign(new Error('relay is rate limiting'), { wait: 3000 });
      if (!res.ok) throw new Error(`relay error ${res.status}`);
    } catch (err) {
      if (attempt >= 4 || this.closed) throw err;
      await sleep(err.wait || 400 * 2 ** attempt);
      return this._postRaw(text, attempt + 1);
    }
  }

  close() {
    this.closed = true;
    clearInterval(this._watch);
    clearTimeout(this._reconnectTimer);
    try { this.es?.close(); } catch { /* already closed */ }
  }
}
