/* Firefox stops being able to seek once a large video loaded from a blob: URL
   has read ahead a certain amount: the picture freezes on a frame and the sound
   stops, with readyState stuck at 2 even though the file is on disk. The same
   bytes served as an HTTP range stream seek anywhere, so on Firefox we hand the
   File to a tiny Service Worker and play it from a same-origin URL. Everywhere
   else (and if the worker cannot start) we keep the ordinary blob URL. */

const SW_URL = new URL('../sw.js', import.meta.url);
const SW_BASE = new URL('./', SW_URL);
const PREFIX = '__localmedia__/';

const IS_FIREFOX = /Firefox\//.test(navigator.userAgent) && !/FxiOS\//.test(navigator.userAgent);
const SUPPORTED = IS_FIREFOX && 'serviceWorker' in navigator &&
  (location.protocol === 'https:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname));

const RANGE = Symbol.for('w2g.rangeTransport');

/** True once the element is playing from the range-capable worker URL, where a
    plain frame-accurate seek is safe. */
export const hasRangeTransport = (video) => !!video && video[RANGE] === true;
function markRange(video, on) { try { video[RANGE] = !!on; } catch { /* frozen object */ } }

let starting = null;
let worker = null;
let keepAlive = null;
const owned = new Map();        // id -> { file, name, mime }
let listening = false;

function listenForResend() {
  if (listening || !('serviceWorker' in navigator)) return;
  listening = true;
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type !== 'need-file' || !owned.has(data.id)) return;
    const held = owned.get(data.id);
    (navigator.serviceWorker.controller || worker)?.postMessage({
      type: 'need-file', id: data.id, file: held.file, name: held.name, mime: held.mime,
    });
  });
}

async function startWorker() {
  if (!SUPPORTED) return null;
  if (starting) return starting;
  starting = (async () => {
    listenForResend();
    const reg = await navigator.serviceWorker.register(SW_URL, { scope: SW_BASE.pathname });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        navigator.serviceWorker.addEventListener(
          'controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    worker = navigator.serviceWorker.controller || reg.active;
    return worker;
  })().catch((err) => { starting = null; throw err; });
  return starting;
}

function newId() {
  const raw = globalThis.crypto?.randomUUID?.() || `${Date.now()}${Math.random()}`;
  return raw.replace(/[^a-z0-9]/gi, '');
}

function keepWorker() {
  if (keepAlive) return;
  // Firefox stops an idle service worker after about half a minute, which would
  // drop the File it is holding. A light ping keeps it (and the file) alive for
  // as long as the page is open; the release message still frees the file data.
  keepAlive = setInterval(() => {
    (navigator.serviceWorker.controller || worker)?.postMessage({ type: 'ping' });
  }, 15000);
}

async function handOff(id, file, timeoutMs) {
  const w = navigator.serviceWorker.controller || worker ||
    (await navigator.serviceWorker.ready).active;
  if (!w) throw new Error('no service worker');
  await new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('service worker did not take the file')), timeoutMs);
    channel.port1.onmessage = (event) => {
      if (event.data?.id !== id) return;
      clearTimeout(timer);
      channel.port1.close();
      event.data.ok ? resolve() : reject(new Error('service worker refused the file'));
    };
    try {
      w.postMessage({ type: 'file', id, file, name: file.name, mime: file.type }, [channel.port2]);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

/** Returns { url, managed, release() } for a File. `managed` means the URL is
    backed by the range-capable worker. */
export async function createLocalMedia(file, video) {
  let handle = null;
  if (SUPPORTED) {
    try {
      await startWorker();
      keepWorker();
      const id = newId();
      // A worker that is just waking can miss the first hand-off, so try again
      // before settling for a blob: URL (which cannot seek in a big Matroska).
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await handOff(id, file, 4000);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
      if (lastErr) throw lastErr;
      owned.set(id, { file, name: file.name, mime: file.type });
      handle = {
        url: new URL(PREFIX + id, SW_BASE).href,
        managed: true,
        release() {
          owned.delete(id);
          (navigator.serviceWorker.controller || worker)?.postMessage({ type: 'release', id });
        },
      };
    } catch {
      handle = null;
    }
  }
  if (!handle) {
    const url = URL.createObjectURL(file);
    handle = { url, managed: false, release() { URL.revokeObjectURL(url); } };
  }
  markRange(video, handle.managed);
  return handle;
}

export function releaseLocalMedia(handle, video) {
  markRange(video, false);
  if (handle) handle.release();
}
