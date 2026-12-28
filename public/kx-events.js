// public/kx-events.js — live updates for a page, through one shared connection.
//
//   <script src="/kx-events.js"></script>
//   …
//   KXEvents.open().onmessage = ev => { if (ev.data === 'results') … };
//
// KXEvents.open() returns an object that behaves like the EventSource it
// replaces (onmessage receives { data }). Behind it, all tabs share a single
// /api/stream connection held by /kx-sse-worker.js, so opening many tabs no
// longer exhausts the browser's six-connections-per-host limit and stalls
// page loads.
//
// Where SharedWorker is not available (Chrome on Android — the Gate Judge
// phones — or a browser with it disabled) it falls back to a plain
// EventSource. That costs one connection on that device only, as before.

'use strict';
window.KXEvents = (() => {
  function direct() {
    return new EventSource('/api/stream');
  }

  function shared() {
    const worker = new SharedWorker('/kx-sse-worker.js', { name: 'kx-sse' });
    const port = worker.port;
    const facade = {
      onmessage: null,
      _listeners: [],
      addEventListener(type, fn) { if (type === 'message') this._listeners.push(fn); },
      removeEventListener(type, fn) { this._listeners = this._listeners.filter(f => f !== fn); },
      close() { port.postMessage({ type: 'bye' }); },
    };
    port.onmessage = e => {
      if (!e.data || e.data.type !== 'message') return;
      const ev = { data: e.data.data };
      if (typeof facade.onmessage === 'function') facade.onmessage(ev);
      facade._listeners.forEach(fn => fn(ev));
    };
    port.start();
    port.postMessage({ type: 'hello' });
    // Leave the worker's list when the page goes away, and rejoin if the page
    // comes back from the back/forward cache.
    addEventListener('pagehide', () => port.postMessage({ type: 'bye' }));
    addEventListener('pageshow', e => { if (e.persisted) port.postMessage({ type: 'hello' }); });
    return facade;
  }

  function open() {
    if (typeof SharedWorker === 'function') {
      try { return shared(); } catch { /* fall through */ }
    }
    return direct();
  }

  return { open };
})();
