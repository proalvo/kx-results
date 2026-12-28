// public/kx-sse-worker.js — one /api/stream connection for every KX-Results tab.
//
// Runs as a SharedWorker (started by /kx-events.js). Every tab of this origin
// connects to the same worker instance; the worker holds ONE EventSource and
// forwards each message to all connected tabs.
//
// Why: browsers allow only six HTTP/1.1 connections per host, and an SSE
// stream holds one for as long as the page is open. With one stream per tab,
// six open tabs (Phase page, Gate Judge, stream controls, overlay previews…)
// used up the whole budget and every further page load or fetch queued
// behind them — menu clicks took 20–30 seconds. Through this worker all tabs
// together use one connection.
//
// The worker exits by itself when the last tab using it is closed.

'use strict';

const ports = new Set();
let source = null;

function ensureSource() {
  if (source) return;
  source = new EventSource('/api/stream');
  source.onmessage = ev => {
    for (const p of ports) {
      try { p.postMessage({ type: 'message', data: ev.data }); }
      catch { ports.delete(p); }
    }
  };
  // EventSource reconnects on its own after a dropped connection (server
  // restart, laptop sleep); nothing to do here.
}

function closeSourceIfIdle() {
  if (ports.size || !source) return;
  source.close();
  source = null;
}

self.onconnect = e => {
  const port = e.ports[0];
  port.onmessage = ev => {
    const msg = ev.data || {};
    if (msg.type === 'hello') { ports.add(port); ensureSource(); }
    if (msg.type === 'bye')   { ports.delete(port); closeSourceIfIdle(); }
  };
  port.start();
};
