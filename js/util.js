/* Small shared helpers. */

export const $ = id => document.getElementById(id);
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class Emitter {
  constructor() { this._h = new Map(); }
  on(name, fn) {
    if (!this._h.has(name)) this._h.set(name, new Set());
    this._h.get(name).add(fn);
    return this;
  }
  emit(name, ...args) {
    for (const fn of this._h.get(name) || []) {
      try { fn(...args); } catch (err) { console.error(`[${name}]`, err); }
    }
  }
}

/* ── encoding ─────────────────────────────────────────────── */

export function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(text) {
  let s = text.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

export async function sha256(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/* ── ids ──────────────────────────────────────────────────── */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // 31 symbols, no 0/o/1/l/i

/** Unbiased random id. 12 symbols is about 59 bits. */
export function randomId(len = 12) {
  let out = '';
  while (out.length < len) {
    const bytes = crypto.getRandomValues(new Uint8Array(len * 2));
    for (const b of bytes) {
      if (b < 248 && out.length < len) out += ALPHABET[b % 31]; // 248 = 31 * 8
    }
  }
  return out;
}

/* ── per-session colours and cats ─────────────────────────── */

export const IRC_COLORS = 10;
export const CAT_COUNT = 7;

/** Stable, random-looking colour slot for a person in one room session. */
export function colorIndex(roomId, pid) {
  const text = `w2g:${roomId || ''}:${pid || ''}`;
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % IRC_COLORS;
}

/** Stable, random-looking cat for a person in one room session. */
export function catIndex(roomId, pid) {
  const text = `w2g-cat:${roomId || ''}:${pid || ''}`;
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % CAT_COUNT;
}

const art = (...lines) => lines.join('\n');
// Keep each ear row centred over the face; the leading space matters.
const CAT_ART = [
  art(' /\\_/\\', '( o.o )', ' > ^ <'),
  art('(=^..^=)'),
  art(' /\\_/\\', '( -.- )', '  U U'),
  art('(=^o.o^=)'),
  art(' /\\_/\\', '( o.o )', '  >~<'),
  art('(=^-.-^=)'),
  art(' /\\_/\\', '( >.< )', '  n n'),
];

export function catArt(slot) {
  const i = Number(slot);
  return CAT_ART[Number.isInteger(i) ? ((i % CAT_COUNT) + CAT_COUNT) % CAT_COUNT : 0];
}

/* ── formatting ───────────────────────────────────────────── */

export function fmtTime(seconds) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function fmtBytes(n) {
  n = Number(n);
  if (!Number.isFinite(n) || n < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function clean(value, max = 40) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/* ── invites ──────────────────────────────────────────────── */

const ROOM_RE = /#r\.([a-z0-9]{8,24})\b/i;

/** Accepts a pasted link, a bare room id, or a legacy manual code. */
export function parseInvite(input) {
  const text = String(input || '').trim();
  if (!text) return null;

  const room = text.match(ROOM_RE);
  if (room) {
    let relay = '';
    try { relay = new URL(text).searchParams.get('relay') || ''; } catch { /* bare id */ }
    return { kind: 'room', roomId: room[1].toLowerCase(), relay };
  }
  if (/^[a-z0-9]{12}$/i.test(text) && !/^[zp]\./.test(text)) {
    return { kind: 'room', roomId: text.toLowerCase(), relay: '' };
  }

  const code = text.match(/#i\.([A-Za-z0-9_.-]+)/);
  const bare = (code ? code[1] : text).replace(/\s+/g, '');
  if (/^[zp]\.[A-Za-z0-9_-]{8,}$/.test(bare)) return { kind: 'code', code: bare };
  return null;
}
