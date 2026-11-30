/* Everything you might want to tweak lives here. */

/* Signaling relay. The invite link only carries a random room id; the two
   browsers meet through this relay (end-to-end encrypted, see relay.js) and
   then talk directly. Any ntfy-compatible server works, including your own:
   https://docs.ntfy.sh/install/ */
export const RELAY_URL = 'https://ntfy.sh';

/* STUN finds your public address. Enough for most home networks. */
export const STUN_SERVERS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

/* TURN relays traffic when two networks cannot reach each other directly
   (carrier-grade NAT, strict firewalls, many mobile connections). Free TURN
   needs an account, so none is bundled. Either list servers here:

     export const TURN_SERVERS = [
       { urls: 'turn:your.server:443?transport=tcp', username: '…', credential: '…' },
     ];

   or point TURN_CREDENTIALS_URL at an endpoint that returns an iceServers
   array. Metered's free tier (20 GB/month) works out of the box:

     export const TURN_CREDENTIALS_URL =
       'https://YOURAPP.metered.live/api/v1/turn/credentials?apiKey=YOURKEY';
*/
export const TURN_SERVERS = [];
export const TURN_CREDENTIALS_URL = '';

export const MAX_GUESTS = 6;               // star topology: the host talks to everyone
/* Live-stream mode, bits per second.
   MAX is only a ceiling: the browser's congestion control decides what is really
   sent. START matters more: it seeds that estimate, so the picture reaches full
   quality in seconds instead of ramping up slowly from ~300 kbps (measured: about
   40% more throughput over the first 15 s, and no early downscale to a smaller
   picture). On a slow upload the browser backs off within a second or two. */
export const STREAM_MAX_BITRATE = 20_000_000;
export const STREAM_START_BITRATE = 6_000_000;
export const STREAM_MIN_BITRATE = 300_000;

/* ── resolved at runtime ──────────────────────────────────── */

/** `?relay=https://…` overrides the relay (handy for self-hosting and tests). */
export function relayUrl() {
  try {
    const q = new URLSearchParams(location.search).get('relay');
    if (q && /^https?:\/\//.test(q)) return q.replace(/\/+$/, '');
  } catch { /* no location */ }
  return RELAY_URL;
}

/** `?startbitrate=0` turns the faster ramp-up off (for comparing); any other number is kbps. */
export function streamStartBitrate() {
  try {
    const q = new URLSearchParams(location.search).get('startbitrate');
    if (q !== null && /^\d+$/.test(q)) return Number(q) * 1000;
  } catch { /* no location */ }
  return STREAM_START_BITRATE;
}

let icePromise = null;

/** STUN + TURN, fetched once per page load. Never blocks for long. */
export function loadIceServers() {
  if (icePromise) return icePromise;
  icePromise = (async () => {
    const servers = [{ urls: STUN_SERVERS }, ...TURN_SERVERS];

    try {
      const raw = localStorage.getItem('w2g:ice'); // manual override for debugging
      if (raw) {
        const list = JSON.parse(raw);
        if (Array.isArray(list)) return list;
      }
    } catch { /* ignore */ }

    if (TURN_CREDENTIALS_URL) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 3500);
        const res = await fetch(TURN_CREDENTIALS_URL, { signal: ctl.signal });
        clearTimeout(timer);
        const list = await res.json();
        if (Array.isArray(list)) servers.push(...list);
      } catch { /* fall back to STUN only */ }
    }
    return servers;
  })();
  return icePromise;
}
