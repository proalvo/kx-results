// public/kx-shell.js — the application shell shared by every operator page.
//
// Each page carries the same small, static skeleton:
//
//   <body data-page="phase">
//   <header class="kx-topbar"> …icon, KX-Results, #navCompName… </header>
//   <div class="kx-layout">
//     <nav class="kx-sidebar" id="kxSidebar" aria-label="Main menu"></nav>
//     <script src="/kx-shell.js"></script>
//     <main class="kx-main"> …page content… </main>
//   </div>
//
// and this script fills in the left menu. The menu is defined once, here, so
// adding a page means one entry below instead of an edit to every HTML file
// (which is how the old "Start Here | Phase page | Setup | …" link rows drifted
// apart). The script runs synchronously right after the empty <nav>, so the
// menu is in place before the page's own content and scripts load.
//
// The top bar stays static HTML on purpose: page scripts write the active
// competition into #navCompName on their own, and that element must exist
// even where this file is not loaded (the jsdom tests do not fetch scripts).
//
// No CSS here: everything visual is in /kx.css. This file only builds markup,
// sets aria-current / aria-selected and toggles classes.

'use strict';
(function () {
  // [label, href, page key, opens in a new tab?]
  const MENU = [
    ['Competition', [
      ['Competitions',          '/start.html',     'start'],
      ['Phase & results',       '/',               'phase'],
      ['Setup',                 '/setup.html',     'setup'],
      ['Import athletes',       '/import-athletes.html', 'import'],
      ['Progression rules',     '/rules.html',     'rules'],
    ]],
    ['Officials', [
      ['Gate Judge',            '/gate-judge.html', 'gate-judge', true],
      ['Timing (Timy3)',        '/setup.html#timy', 'timy'],
    ]],
    ['Streaming', [
      // The streaming director's own page; opens in its own window.
      ['Streaming overlays',    '/stream-director.html', 'stream-director', 'window'],
    ]],
    ['Output', [
      ['Print start lists',     '/print-startlists.html',  'print-startlists', true],
      ['Print results',         '/print-competition.html', 'print-competition', true],
      ['Leaderboard',           '/leaderboard?interval=30', 'leaderboard', 'window'],
      ['Publish to website',    '/setup.html#publish',     'publish'],
    ]],
    ['Help', [
      ['About KX-Results',      '/about.html',     'about'],
    ]],
  ];

  const esc = s => String(s).replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const page = document.body.dataset.page || '';

  // ---- left menu ----------------------------------------------------------
  const nav = document.getElementById('kxSidebar');
  if (nav) {
    nav.innerHTML = MENU.map(([group, items]) => `
      <div class="kx-nav-group">
        <span class="kx-nav-label">${esc(group)}</span>
        ${items.map(([label, href, key, newTab]) => `
          <a href="${esc(href)}" data-key="${key}"
             ${key === page ? 'aria-current="page"' : ''}
             ${newTab ? 'target="_blank" rel="noopener"' : ''}
             ${newTab === 'window' ? 'data-window="1"' : ''}>${esc(label)}${
             newTab ? `<span class="kx-ext" aria-label="opens in a new ${
               newTab === 'window' ? 'window' : 'tab'}">↗</span>` : ''}</a>`
        ).join('')}
      </div>`).join('');
  }

  // ---- Leaderboard / Streaming overlays: LAN address, own window -----------
  // Both are usually shown on a screen or another computer at the venue, so its link should be one that works there. When this GUI was
  // opened through localhost, swap in this computer's network address (from
  // /api/server-address); when it was opened by IP or name, keep that.
  // Clicking opens it in a separate browser window (reused on later clicks),
  // so it can be dragged to the venue screen.
  const isLocal = h => h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h);
  if (nav) {
    nav.querySelectorAll('a[data-window]').forEach(a => {
      if (isLocal(location.hostname) && typeof fetch === 'function') {
        fetch('/api/server-address').then(r => r.json()).then(s => {
          if (s.addresses && s.addresses[0]) {
            const u = new URL(a.getAttribute('href'), location.href);
            u.hostname = s.addresses[0];
            u.port = String(s.port || location.port);
            a.href = u.toString();
          }
        }).catch(() => { /* keep the localhost link */ });
      }
      a.addEventListener('click', e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;  // let the browser decide
        e.preventDefault();
        const w = window.open(a.href, 'kx-' + a.dataset.key, 'popup,width=1600,height=900');
        if (w) w.focus(); else window.open(a.href, '_blank');   // popup blocked: plain tab
      });
    });
  }

  // ---- menu toggle on small screens ---------------------------------------
  const top = document.querySelector('.kx-topbar');
  if (top && nav && !top.querySelector('.kx-menu-toggle')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'kx-menu-toggle';
    btn.textContent = 'Menu';
    btn.setAttribute('aria-controls', 'kxSidebar');
    btn.setAttribute('aria-expanded', 'false');
    btn.onclick = () => {
      const open = document.body.classList.toggle('kx-menu-open');
      btn.setAttribute('aria-expanded', String(open));
    };
    top.appendChild(btn);
  }

  // ---- active competition in the top bar ----------------------------------
  // Most pages already write it themselves; this covers the ones that do not
  // (Rules, Stream controls) and costs one small GET.
  const compEl = document.getElementById('navCompName');
  if (compEl && typeof fetch === 'function') {
    fetch('/api/app-state').then(r => r.json()).then(s => {
      if (compEl.textContent.trim() === '—' || !compEl.textContent.trim())
        compEl.textContent = s.competition_name || 'No active competition';
    }).catch(() => {});
  }

  // ---- tabs ---------------------------------------------------------------
  // <div class="kx-tabs" role="tablist" data-tabs="setup">
  //   <button role="tab" aria-controls="tab-competition">Competition</button> …
  // </div>
  // <section class="kx-tabpanel" id="tab-competition" role="tabpanel"> … </section>
  //
  // A #hash that points at a panel, or at anything inside one (#timy,
  // #publish), opens that panel, so menu entries and links from other pages
  // land on the right tab. The last tab used is remembered per page.
  function initTabs() {
    document.querySelectorAll('.kx-tabs').forEach(list => {
      const tabs = [...list.querySelectorAll('[role="tab"]')];
      const panels = tabs.map(t => document.getElementById(t.getAttribute('aria-controls')));
      const key = 'kx-tab:' + (list.dataset.tabs || location.pathname);

      const select = (i, focus) => {
        tabs.forEach((t, k) => {
          const on = k === i;
          t.setAttribute('aria-selected', String(on));
          t.tabIndex = on ? 0 : -1;
          if (panels[k]) panels[k].hidden = !on;
        });
        if (focus) tabs[i].focus();
        try { sessionStorage.setItem(key, tabs[i].getAttribute('aria-controls')); } catch { /* private mode */ }
      };
      const indexFor = id => {
        if (!id) return -1;
        const el = document.getElementById(id);
        return el ? panels.findIndex(p => p && (p === el || p.contains(el))) : -1;
      };

      tabs.forEach((t, i) => {
        t.addEventListener('click', () => select(i));
        t.addEventListener('keydown', e => {
          const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
          if (!d) return;
          e.preventDefault();
          select((i + d + tabs.length) % tabs.length, true);
        });
      });

      const fromHash = () => {
        const i = indexFor(decodeURIComponent(location.hash.slice(1)));
        if (i >= 0) {
          select(i);
          const el = document.getElementById(decodeURIComponent(location.hash.slice(1)));
          if (el && !panels.includes(el) && el.scrollIntoView) el.scrollIntoView();
          return true;
        }
        return false;
      };
      window.addEventListener('hashchange', fromHash);

      if (!fromHash()) {
        let saved = null;
        try { saved = sessionStorage.getItem(key); } catch { /* private mode */ }
        const i = saved ? panels.findIndex(p => p && p.id === saved) : -1;
        select(i >= 0 ? i : 0);
      }
    });
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', initTabs);
  else initTabs();

  // Menu links to a #section of the page already open: the hashchange above
  // switches the tab, nothing else to do. Close the small-screen menu after a
  // pick so the content is visible.
  if (nav) nav.addEventListener('click', e => {
    if (e.target.closest('a')) document.body.classList.remove('kx-menu-open');
  });

  // Expose the menu for tests.
  window.KXShell = { MENU };
})();
