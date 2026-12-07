/* Serves a video the host picked from disk over a same-origin, range-capable
   URL. Firefox's blob: transport stops being seekable past the region it has
   read ahead (large Matroska files wedge), while an HTTP range stream seeks
   anywhere in the file. A Service Worker gives us that stream with no server:
   the page hands it the File and it answers Range requests by slicing it. */

const PREFIX = '__localmedia__/';
const files = new Map();        // id -> { file, name, mime }
const waiting = new Map();      // id -> { promise, resolve } while we ask a page to re-send

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  if (data.type === 'file' && data.id && data.file) {
    files.set(data.id, { file: data.file, name: data.name || '', mime: data.mime || data.file.type || '' });
    if (port) port.postMessage({ id: data.id, ok: true });
    const resume = waiting.get(data.id);
    if (resume) { waiting.delete(data.id); resume.resolve(true); }
  } else if (data.type === 'release' && data.id) {
    files.delete(data.id);
    if (port) port.postMessage({ id: data.id, ok: true });
  } else if (data.type === 'need-file' && data.id && data.file) {
    // A page answering our request for a file lost when this worker restarted.
    files.set(data.id, { file: data.file, name: data.name || '', mime: data.mime || data.file.type || '' });
    const resume = waiting.get(data.id);
    if (resume) { waiting.delete(data.id); resume.resolve(true); }
  }
  // 'ping' just keeps the worker (and its File handles) alive.
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const at = url.pathname.indexOf(PREFIX);
  if (at === -1) return;
  const id = url.pathname.slice(at + PREFIX.length).split('/')[0];
  event.respondWith(respond(id, event.request));
});

function mimeFor(entry) {
  if (entry.mime) return entry.mime;
  if (/\.(mkv|mk3d|mka)$/i.test(entry.name)) return 'video/x-matroska';
  if (/\.webm$/i.test(entry.name)) return 'video/webm';
  if (/\.(mp4|m4v)$/i.test(entry.name)) return 'video/mp4';
  if (/\.mov$/i.test(entry.name)) return 'video/quicktime';
  return 'application/octet-stream';
}

// A media loader may ask for "bytes=N-" (everything to the end). Handing back a
// six-gigabyte body makes Firefox buffer the whole remainder in memory, so cap
// each response at a modest chunk; the loader simply asks for the next one.
const MAX_CHUNK = 4 * 1024 * 1024;

async function respond(id, request) {
  let entry = files.get(id);
  if (!entry) entry = await requestFromPages(id);

  const type = mimeFor(entry || { name: '' });
  const common = { 'Accept-Ranges': 'bytes', 'Content-Type': type, 'Cache-Control': 'no-store' };
  if (!entry) return new Response('gone', { status: 404, headers: common });

  const file = entry.file;
  const size = file.size;
  const range = request.headers.get('Range');

  if (!range) {
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { ...common, 'Content-Length': String(size) } });
    }
    return new Response(file.stream(), { status: 200, headers: { ...common, 'Content-Length': String(size) } });
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) return new Response(null, { status: 416, headers: { ...common, 'Content-Range': `bytes */${size}` } });

  let start;
  let end;
  if (m[1] === '') {
    // Suffix range: keep the very end of the file, not the start of the tail.
    const suffix = Math.min(parseInt(m[2], 10) || 0, size);
    start = size - suffix;
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return new Response(null, { status: 416, headers: { ...common, 'Content-Range': `bytes */${size}` } });
  }

  if (m[1] === '') start = Math.max(start, end - MAX_CHUNK + 1);
  else end = Math.min(end, start + MAX_CHUNK - 1);
  const length = end - start + 1;
  const headers = {
    ...common,
    'Content-Length': String(length),
    'Content-Range': `bytes ${start}-${end}/${size}`,
  };
  const body = request.method === 'HEAD' ? null : file.slice(start, end + 1).stream();
  return new Response(body, { status: 206, headers });
}

/* If this worker was restarted, its in-memory File handles are gone. Ask the
   page that owns the file to send it again, then carry on with the request. */
async function requestFromPages(id) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  if (!clients.length) return null;
  const done = waitForFile(id);
  for (const client of clients) client.postMessage({ type: 'need-file', id });
  const ok = await done;
  return ok ? files.get(id) || null : null;
}

function waitForFile(id) {
  const existing = waiting.get(id);
  if (existing) return existing.promise;
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  const entry = { promise, resolve };
  waiting.set(id, entry);
  setTimeout(() => {
    if (waiting.get(id) === entry) { waiting.delete(id); resolve(false); }
  }, 3000);
  return promise;
}
