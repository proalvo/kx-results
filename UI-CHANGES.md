# KX-Results — UI redesign

## What changed

**New shared files (public/)**
- `kx.css`: one stylesheet for all the operator pages. It holds the design tokens (brand orange from the icon, navy, status colours), the app shell, cards, forms, buttons, tables, tabs, the Phase page, the stream controls, the Timy3 panel and the Gate Judge mobile layout.
- `kx-shell.js`: builds the text-only left menu (Competition / Officials / Streaming / Output), marks the current page, writes the active competition into the top bar, adds a Menu button on small screens and runs the tab panels.
- `icon.png`: the KX icon. It's used in the top bar, as the browser favicon and as the Electron window and launcher icon. A copy is in `build/icon.png`.

**Pages moved to the shell:** `index.html` (Phase & results), `setup.html`, `start.html` (Competitions), `rules.html`, `starttiin.html`, `stream-startlist-control.html`, `stream-results-control.html`. Each one now has:
- a top bar with the icon, the KX-Results name, the active competition and a Switch link
- the left menu
- content in cards
- no `<style>` block, no `style=""` attributes and no `element.style` writes. Scripts toggle `hidden` or classes instead.

**Setup** is split into tabs: Competition, TT timing, Events, Athletes, Branding, Website publishing. Links to `/setup.html#timy`, `#publish` or `#tab-events` open the right tab.

**Gate Judge** (`gate-judge.html`) uses the same stylesheet, with a compact top bar and large touch targets. There is no menu on this page.

**JavaScript:** `timy-panel.js` no longer injects a CSS string, and `timy-setup.js` no longer writes inline styles. Their look is in `kx.css`.

**Not changed on purpose:**
- `stream-results.html` and `stream-startlist.html` are transparent 1080p OBS overlays.
- `print*.html` are paper layouts.

**Server:** `server.js` now serves `.png`, `.ico` and `.json` with the correct content types, and adds `charset=utf-8` to text types.

## Streaming overlays (streaming director's page)

The Start list graphics and Results graphics controls are now one standalone page, `public/stream-director.html`, for the streaming director.
- **Standalone:** like the Gate Judge screen, it has no menu and no PIN, so it can run on a separate computer or tablet.
- **Active competition:** it always works on the active competition. The top bar shows that competition and a Connected / Not connected indicator.
- **Two columns,** Start list graphics and Results graphics:
  - Each has a green LIVE box showing what is on air now, kept current across every open window.
  - Each has an event list and its own "Show on … stream" button.
  - Results also has Official / Final Result or a specific heat, chosen with the Phase / Heat steppers or the arrow keys.
- **Same event for both:** one event list drives both graphics.
  - It is remembered on that computer.
  - Choosing an event only selects it. Nothing goes on air until a Show button is pressed.
  - When it is switched on, it takes the start list's event.
- **Browser sources for the streaming software:** both overlay addresses with Copy buttons. If the page was opened through localhost, they use this computer's network address. The section is open the first time on a computer and folded after that.
- **Menu:** the Streaming group now has one entry, **Streaming overlays ↗**, which opens the page in its own browser window and reuses it on later clicks.
- **Old addresses:** `stream-startlist-control.html` and `stream-results-control.html` now forward to the new page, so old bookmarks keep working.

## Leaderboard in the menu

- **Menu:** "Leaderboard" is in the Output group, right after Print results. It links to `/leaderboard?interval=30`, so events rotate every 30 seconds.
- **Network address:** if the GUI was opened as `http://localhost:…`, the link uses this computer's network address instead, e.g. `http://192.168.86.43:3001/leaderboard?interval=30`. That lets the same link work on a venue screen or another computer. If the GUI was opened by IP address or name, the link keeps that address.
- **Address source:** the new `GET /api/server-address` reports it. Private IPv4 ranges are preferred, 192.168.x first. If the server only listens on loopback (`KX_HOST=127.0.0.1`), no address is reported and the link stays on localhost.
- **Opening:** a click opens the Leaderboard in its own browser window, which can be dragged to the venue screen. Later clicks reuse that window. If the browser blocks pop-ups, it opens in a new tab instead. Ctrl-click and Shift-click behave as usual.

## Help › About KX-Results

- **Menu:** a new last group, Help, with one item, About KX-Results.
- **Page** (`public/about.html`), three cards:
  - KX-Results: the icon, the name, "Result service for ICF Kayak Cross competitions" and the installed version.
  - Instructions and software: a link to https://github.com/proalvo/kx-results, which opens in a new tab.
  - Contact: "Questions, feedback and bug reports:", Kari Nykänen, and k_nykanen@hotmail.com as a mail link.
- **Version** comes from `package.json` through the new `GET /api/version`, so it updates with each release.

## Phase & results: button layout

- **Live tracking** is now in the page header, next to Print. The "Gate Judge phones see: …" status stays in the strip under the Event / Phase / Heat selector.
- **Auto-rank this heat** and **Apply progression from this phase** moved to the bottom row. The order there is: Create Time Trial start list · Auto-rank this heat · Apply progression from this phase · Compile Official Result.

## Import athletes

**New menu item and page:** "Import athletes" comes right after Setup, at `public/import-athletes.html`. It replaces the "Import from starttiin.fi" menu item.

**CSV file.** The upload moved here from Setup › Athletes and now has three steps: Choose file → Check → Save.
- **Check** shows every row of the file, grouped by event:
  - **OK** rows will be added.
  - **Check** rows will be added but are worth a look. Example: the row is linked by ICF or NF id to an athlete who is already on the server.
  - **Left out** rows are skipped, with the reason: unknown event code, missing bib or name, a country that isn't a 3-letter code, a bib already used in the event or earlier in the file, or an athlete already entered in the event.
- **Save** adds the OK and Check rows and nothing else.
- Check and Save run the same server code (`POST /api/athletes/upload` with `check_only: true`), so Save does exactly what Check showed.
- Before, one bad row could stop the whole upload, for example a country like "FINLAND". Now that row is listed as left out and the rest are saved.

**Integrations** section:
- A starttiin.fi card with a button to `starttiin.html`. That page now shows "Import athletes" as the current menu item.
- A "More integrations" card for future integrations.

## Setup › Athletes: all events
- The "Show" list starts with **All events**, which lists every entry in the competition. An athlete in two events appears twice, because the bib belongs to the entry.
- A new **Event** column shows each entry's event code. Hovering over the code shows the event name.
- Editing and Remove work in both views. Remove stays locked for an event whose Time Trial has recorded times.
- A count line under the table shows the number of entries, athletes and events.
- The CSV upload is replaced by a link to Import athletes.
- `GET /api/athletes` now also accepts `?competition_id=…`. Rows from either form include `event_code` and `event_name`.

## Stream control pages use the active competition (now part of Streaming overlays)

`stream-startlist-control.html` and `stream-results-control.html` no longer have a competition picker:
- They always list the events of the active competition, which is chosen on Competitions.
- If the active competition is switched while a page is open, the event list and the top bar follow without a reload. The selected event is kept when the list refreshes.
- With no events in the active competition, the page says so, and the "Show this" button does nothing.

**Wording on both pages:**
- "OBS Browser Source" → "Browser source for the streaming software". OBS Studio is mentioned only as an example.
- The address field label is now "Browser source address".
- The claims "set this ONCE", "forever" and "it never changes" are removed. The hint now says to update the address in the streaming software if this computer's IP address changes.
- "Overlay" wording became "streaming graphics" or "Preview in a new tab".

## Outdoor contrast

The scoring desk is often outdoors, so `kx.css` now targets daylight readability:
- All text is at least 7:1 against its background (WCAG AAA). Before, grey text was about 5:1 and placeholders 3:1.
- Body text is darker navy (#0B1F33), and secondary text is dark slate (#3A4855) instead of light grey.
- Field borders are at least 3:1 and card borders 2.5:1. Before, they were 1.3–1.5:1 and nearly invisible in sunlight.
- Body text is 15 px. Labels, table headers and menu text are larger and bolder.
- Primary buttons and links use a deeper orange (#844300). White text on it is 7:1.
- FLT and RAL gate cells use stronger fills with an outline. An empty gate shows a dark dash.
- `test/ui-shell.test.js` checks all of these ratios, so a later colour change can't lower them by accident.

## Fix: slow page loads with several tabs open

Every page used to keep its own live-update connection (`/api/stream`) open. Browsers allow only 6 connections per server address, so with about six KX-Results tabs open, every new page load and fetch queued for 20–30 seconds.

All tabs now share one connection:
- `public/kx-sse-worker.js` is a SharedWorker that holds a single `/api/stream` and forwards each message to every tab. It closes the connection when the last tab closes.
- `public/kx-events.js` provides `KXEvents.open()`, a drop-in replacement for `new EventSource('/api/stream')`. Where SharedWorker isn't available, such as Chrome on Android (the Gate Judge phones), it falls back to a normal EventSource on that device.
- All 10 pages with live updates now use it, including the OBS overlays.

Measured in Chrome: before the fix, page loads stalled once 5–6 extra tabs were open. After it, loads stay under 0.2 s with 10 extra tabs open, and the server sees 1 stream for 7 tabs.

## Tests

- New: `test/ui-shell.test.js` (44 tests, including the shared live-update connection, the stream control pages, the Import athletes Check/Save and the All events list). It covers the static checks for no inline styling, the menu built in jsdom, the tabs and hash links, the WCAG contrast of the colour tokens, and the icon, CSS and JS served over HTTP.
- `test/print-competition-http.test.js` now closes the server with `stop()`, so the run exits.
- `test/setup-ui.test.js` now closes its jsdom windows when the file is done, so the page's polling timers no longer keep the test process running.
- `npm test` is plain `node --test` again. An earlier version used `--test-force-exit`, but that sometimes stopped `engine.test.js` partway, so up to 13 of its tests silently didn't run.

These tests failed before this change too and are untouched by it:
- `test/bridge.test.js`: it requires `../lib/protocol`, so it belongs in `timy-bridge/test/`.
- `print-competition-render`: one time-zone test and two column tests.
- `publisher-event-delete`
- the timy-bridge test "close gives up on a port whose device is gone"

To run the UI tests that need jsdom: `npm install --save-dev jsdom`.
