/* Send a whole file to a guest over a dedicated data channel, so they can
   watch their own local copy (perfect quality, fully seekable, and sync only
   needs tiny messages afterwards). */

const CHUNK = 16 * 1024;          // default message size, safe for every browser
const BLOCK = 1024 * 1024;        // how much we read from disk at once
const HIGH = 4 * 1024 * 1024;     // pause sending above this much queued data
const LOW = 1024 * 1024;
const FLUSH = 8 * 1024 * 1024;    // receiver wraps data into Blobs this often

function drain(dc) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', ok);
      dc.removeEventListener('close', bad);
    };
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('connection closed')); };
    dc.addEventListener('bufferedamountlow', ok);
    dc.addEventListener('close', bad);
  });
}

/**
 * Sender side. Resolves once the receiver acknowledges the whole file.
 * Returns { done, cancel }.
 */
export function sendFile(pc, tid, file, { onProgress, chunk = CHUNK, high = HIGH, low = LOW, block = BLOCK } = {}) {
  const dc = pc.createDataChannel(`file:${tid}`, { ordered: true });
  dc.bufferedAmountLowThreshold = low;
  let cancelled = false;

  const done = new Promise((resolve, reject) => {
    let acked = false;
    dc.onmessage = ev => {
      try { if (JSON.parse(ev.data).t === 'done') { acked = true; resolve(); } } catch { /* ignore */ }
    };
    dc.onclose = () => { if (!acked) reject(new Error(cancelled ? 'cancelled' : 'connection closed')); };

    dc.onopen = async () => {
      try {
        dc.send(JSON.stringify({
          t: 'start', tid, name: file.name, size: file.size, mime: file.type || '',
        }));
        let off = 0;
        let lastReport = 0;
        while (off < file.size && !cancelled) {
          const buf = await file.slice(off, off + block).arrayBuffer();
          for (let p = 0; p < buf.byteLength; p += chunk) {
            if (cancelled || dc.readyState !== 'open') throw new Error('cancelled');
            if (dc.bufferedAmount > high) await drain(dc);
            dc.send(new Uint8Array(buf, p, Math.min(chunk, buf.byteLength - p)));
          }
          off += buf.byteLength;
          const now = performance.now();
          if (now - lastReport > 250) { lastReport = now; onProgress?.(off, file.size); }
        }
        if (cancelled) throw new Error('cancelled');
        onProgress?.(file.size, file.size);
        dc.send(JSON.stringify({ t: 'end' }));
        // Wait for the ack; give up after a while so we never hang forever.
        setTimeout(() => { if (!acked) reject(new Error('receiver did not confirm')); }, 30000);
      } catch (err) {
        reject(err);
      }
    };
  });

  const cancel = () => {
    cancelled = true;
    try { dc.close(); } catch { /* already closed */ }
  };
  done.catch(() => {}).finally(() => { try { dc.close(); } catch { /* already closed */ } });
  return { done, cancel };
}

/**
 * Receiver side. Wire an incoming `file:*` channel.
 * Callbacks: onStart(header), onProgress(got, total), onDone(File), onError(Error)
 */
export function receiveFile(dc, { onStart, onProgress, onDone, onError }) {
  dc.binaryType = 'arraybuffer';
  let header = null;
  let got = 0;
  let finished = false;
  let batch = [];
  let batchBytes = 0;
  const parts = [];
  let lastReport = 0;

  const fail = err => { if (!finished) { finished = true; onError?.(err); } };

  dc.onmessage = ev => {
    if (finished) return;
    if (typeof ev.data === 'string') {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'start') { header = m; onStart?.(m); return; }
      if (m.t === 'end') {
        if (!header) return fail(new Error('unexpected transfer data'));
        if (batch.length) parts.push(new Blob(batch));
        const blob = new Blob(parts, { type: header.mime || 'video/mp4' });
        if (blob.size !== header.size) return fail(new Error('file arrived incomplete'));
        finished = true;
        try { dc.send(JSON.stringify({ t: 'done' })); } catch { /* sender will time out */ }
        onDone?.(new File([blob], header.name, { type: header.mime || blob.type }));
      }
      return;
    }

    // Binary chunk. Wrapping into Blobs lets the browser spill big files to
    // disk instead of holding every byte in JavaScript memory.
    batch.push(ev.data);
    got += ev.data.byteLength;
    batchBytes += ev.data.byteLength;
    if (batchBytes >= FLUSH) { parts.push(new Blob(batch)); batch = []; batchBytes = 0; }

    const now = performance.now();
    if (header && now - lastReport > 250) { lastReport = now; onProgress?.(got, header.size); }
  };

  dc.onclose = () => fail(new Error('transfer was interrupted'));
  dc.onerror = () => fail(new Error('transfer failed'));
}
