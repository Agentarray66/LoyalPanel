'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const POLL_MS = 180;

function sendEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readRange(file, offset, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const n = fs.readSync(fd, buffer, done, length - done, offset + done);
      if (!n) break;
      done += n;
    }
    return buffer.subarray(0, done);
  } finally {
    fs.closeSync(fd);
  }
}

function snapshot(file, source, tail) {
  let stat;
  try { stat = fs.statSync(file); } catch { stat = null; }
  if (!stat || !stat.isFile()) return { lines: [], size: 0, offset: 0, partial: '' };
  // Log files are small enough for a consistent snapshot read (a few MiB).
  // Use the byte length of this exact read as the cursor. stat.size may be
  // smaller if the engine appends between stat() and readFileSync(), which
  // would otherwise re-send those bytes on the next poll.
  const buffer = fs.readFileSync(file);
  const text = buffer.toString('utf8');
  let offset = buffer.length;
  let partial = '';
  if (!text.endsWith('\n')) {
    const cut = Math.max(text.lastIndexOf('\n') + 1, 0);
    partial = text.slice(cut);
    offset = buffer.length - Buffer.byteLength(partial, 'utf8');
  }
  const complete = (partial ? text.slice(0, text.length - partial.length) : text).replace(/\r\n/g, '\n').split('\n');
  if (complete[complete.length - 1] === '') complete.pop();
  const lines = tail > 0 ? complete.slice(-tail) : complete;
  return { lines, size: buffer.length, offset, partial };
}

// Follows one append-only file using Server-Sent Events. Every line is sent as
// its original text (only the line terminator is removed), so no fields are lost.
function streamLogFile(req, res, { file, source, tail = 0 }) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 500\n\n');
  let state = snapshot(file, source, tail);
  const hello = (snap, reset) => sendEvent(res, reset ? 'reset' : 'snapshot', {
    source, file: path.basename(file), lines: snap.lines, size: snap.size, offset: snap.offset,
    reset: Boolean(reset), mode: 'raw-text-lines', at: new Date().toISOString(),
  });
  hello(state, false);
  let closed = false;
  let ticks = 0;
  let partial = state.partial;
  let offset = state.offset;
  const decoder = new StringDecoder('utf8');
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
  };
  const poll = () => {
    if (closed) return;
    ticks++;
    if (ticks % 55 === 0 && !res.writableEnded) res.write(': heartbeat\n\n');
    let stat;
    try { stat = fs.statSync(file); } catch {
      if (offset !== 0 || partial) { offset = 0; partial = ''; decoder.end(); state = snapshot(file, source, 0); hello(state, true); }
      return;
    }
    if (stat.size < offset) {
      // Truncated or rotated (api.log rotates at 8 MiB): start a fresh snapshot.
      decoder.end();
      partial = '';
      state = snapshot(file, source, 0);
      offset = state.offset;
      partial = state.partial;
      hello(state, true);
      return;
    }
    if (stat.size === offset) return;
    try {
      const data = readRange(file, offset, stat.size - offset);
      offset += data.length;
      partial += decoder.write(data);
      const pieces = partial.split(/\r?\n/);
      partial = pieces.pop() || '';
      const lines = pieces.filter((line, index) => index < pieces.length - 1 || line !== '' || partial === '');
      const meaningful = lines.filter((line, index) => !(index === lines.length - 1 && line === ''));
      if (meaningful.length) sendEvent(res, 'lines', { source, lines: meaningful, size: stat.size, offset, at: new Date().toISOString() });
    } catch { /* transient read error: retry on the next tick */ }
  };
  const timer = setInterval(poll, POLL_MS);
  req.on('close', cleanup);
  req.on('aborted', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

module.exports = { streamLogFile, snapshot };
