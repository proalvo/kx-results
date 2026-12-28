// test/stream.test.js — the stream: one overlay (stream.html), one state row,
// controlled from stream-director.html.
//
//   node --test test/stream.test.js

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open, migrate, uuid } = require('../lib/db');
const { api } = require('../lib/api');

const PUBLIC = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'stream.html'), 'utf8');
// Runs functions of the shipped page itself, not copies of them.
const fromPage = (patterns, names, args = {}) => {
  const src = patterns.map(p => html.match(p)[0]).join('\n');
  return new Function(...Object.keys(args), `${src}\nreturn { ${names.join(', ')} };`)(...Object.values(args));
};

function setup() {
  const db = open(':memory:');
  const messages = [];
  const routes = api(db, m => messages.push(m));
  const compId = uuid(), eventId = uuid();
  db.prepare(`INSERT INTO competition (competition_id, competition_name, start_date,
    end_date, country, location, type, gate_judge_pin)
    VALUES (?, 'Test Cup', '2026-08-01', '2026-08-01', 'FIN', 'Vantaa', 'DOMESTIC', '1234')`).run(compId);
  db.prepare(`INSERT INTO event (event_id, competition_id, event_code, event_name, gates)
              VALUES (?, ?, 'KXM', 'Kayak Cross Men', 6)`).run(eventId, compId);
  return { db, eventId, messages,
    state: () => ({ ...routes['GET /api/stream-state']({}) }),
    patch: body => routes['PATCH /api/stream-state']({}, body),
    routes };
}
const HIDDEN = { event_id: null, graphic: null, phase: null, group_no: null };

// ------------------------------------------------------------------- state
test('stream state: hidden at first, then show, replace and hide', () => {
  const { db, eventId, messages, state, patch } = setup();
  assert.deepEqual(state(), HIDDEN);

  const startlist = { event_id: eventId, graphic: 'startlist', phase: 'SF', group_no: 2 };
  patch(startlist);
  assert.deepEqual(state(), startlist, 'the director chooses the start list heat');

  const heat = { event_id: eventId, graphic: 'heat', phase: 'SF', group_no: 1 };
  patch(heat);
  assert.deepEqual(state(), heat, 'a new graphic replaces the old one');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM stream_state').get().c, 1, 'one graphic at a time');

  patch({ event_id: null });
  assert.deepEqual(state(), HIDDEN);
  assert.deepEqual(messages, ['stream-state', 'stream-state', 'stream-state'], 'overlays are told each time');
});

test('stream state: Final Result keeps no phase or heat', () => {
  const { eventId, state, patch } = setup();
  patch({ event_id: eventId, graphic: 'final', phase: 'SF', group_no: 1 });
  assert.deepEqual(state(), { event_id: eventId, graphic: 'final', phase: null, group_no: null });
});

test('stream state: bad requests are refused and leave the stream alone', () => {
  const { eventId, state, patch } = setup();
  const shown = { event_id: eventId, graphic: 'heat', phase: 'TT', group_no: 1 };
  patch(shown);
  assert.throws(() => patch({ event_id: eventId, graphic: 'results' }), /Invalid graphic/);
  assert.throws(() => patch({ event_id: eventId, graphic: 'startlist' }), /phase and heat/);
  assert.throws(() => patch({ event_id: eventId, graphic: 'heat', phase: 'SF' }), /phase and heat/);
  assert.throws(() => patch({ event_id: 'nope', graphic: 'final' }), /Unknown event_id/);
  assert.deepEqual(state(), shown);
});

test('stream state: deleting the event on the stream hides the graphic', () => {
  const { eventId, state, patch, routes } = setup();
  patch({ event_id: eventId, graphic: 'final' });
  routes['DELETE /api/events']({}, { event_id: eventId });
  assert.deepEqual(state(), HIDDEN);
});

// ----------------------------------------------------------------- upgrade
test('upgrade: an older kx.db gets the new stream_state and keeps its data', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kx-')), 'kx.db');
  let db = open(file);
  const fresh = db.prepare('PRAGMA table_info(stream_state)').all();
  const compId = uuid();
  db.prepare(`INSERT INTO competition (competition_id, competition_name, start_date,
    end_date, country, location, type, gate_judge_pin)
    VALUES (?, 'Old Cup', '2025-08-01', '2025-08-01', 'FIN', 'Vantaa', 'DOMESTIC', '1234')`).run(compId);
  db.exec(`DROP TABLE stream_state;
    CREATE TABLE stream_state (
      stream_key TEXT PRIMARY KEY CHECK (stream_key IN ('startlist', 'results')),
      event_id TEXT REFERENCES event(event_id),
      mode TEXT, phase TEXT, group_no INTEGER, updated_at TEXT);
    INSERT INTO stream_state (stream_key) VALUES ('startlist'), ('results');`);
  db.close();

  db = open(file);
  const same = rows => rows.map(c => ({ ...c }));
  assert.deepEqual(same(db.prepare('PRAGMA table_info(stream_state)').all()), same(fresh),
    'the table made by lib/db.js matches schema.sql');
  assert.ok(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger'
                        AND name = 'trg_stream_state_updated'`).get());
  assert.equal(db.prepare('SELECT competition_name AS n FROM competition').get().n, 'Old Cup');
  db.prepare(`INSERT INTO stream_state (stream_key) VALUES ('main')`).run();
  migrate(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM stream_state').get().c, 1, 'running it again changes nothing');
  db.close();
});

// ----------------------------------------------------------------- overlay
test('stream.html: time shown only when clean, fault/status shown instead otherwise', () => {
  const { timeOrFault } = fromPage(
    [/const fmtTime = [\s\S]*?;\n/, /function timeOrFault\([\s\S]*?\n}/], ['timeOrFault']);
  assert.deepEqual(timeOrFault({ time_ms: 210000 }), { text: '3:30.00', fault: false });
  assert.deepEqual(timeOrFault({ time_ms: 91230, gate4: 'FLT' }), { text: 'FLT @ G4', fault: true });
  assert.deepEqual(timeOrFault({ time_ms: 91230, gate2: 'RAL', gate4: 'FLT' }), { text: 'RAL @ G2', fault: true });
  for (const status of ['DNS', 'DNF', 'DSQ'])
    assert.deepEqual(timeOrFault({ time_ms: 91230, status }), { text: status, fault: true });
});

const loader = answers => {
  const asked = [];
  const { load } = fromPage(
    [/const bySlot = .*\n/, /const heatTitle = .*\n/, /async function load\([\s\S]*?\n}/], ['load'],
    { get: async url => { asked.push(url); return answers(url); } });
  return { load, asked };
};

test('stream.html: a start list stays in slot order after the heat is ranked', async () => {
  // /api/phase returns ranked rows in rank order.
  const { load } = loader(() => [{ slot_no: 3, rank: 1 }, { slot_no: 1, rank: 2 }, { slot_no: 2, rank: 3 }]);
  const start = await load({ event_id: 'e', graphic: 'startlist', phase: 'SF', group_no: 2 });
  assert.equal(start.layout, 'lower-third');
  assert.equal(start.title, 'SF — Heat 2');
  assert.deepEqual(start.rows.map(r => r.slot_no), [1, 2, 3]);
  const result = await load({ event_id: 'e', graphic: 'heat', phase: 'SF', group_no: 2 });
  assert.deepEqual(result.rows.map(r => r.rank), [1, 2, 3], 'the result keeps the rank order');
});

test('stream.html: the final is written out', async () => {
  const { load } = loader(() => [{ slot_no: 1, rank: 1 }]);
  for (const graphic of ['startlist', 'heat'])
    assert.equal((await load({ event_id: 'e', graphic, phase: 'F', group_no: 1 })).title, 'Final — Heat 1');
});

test('stream.html: Time Trial start list falls back to the uploaded roster', async () => {
  const { load, asked } = loader(url => url.startsWith('/api/athletes') ? [{ bib: '1' }] : []);
  const g = await load({ event_id: 'e', graphic: 'startlist', phase: 'TT', group_no: 1 });
  assert.equal(g.layout, 'startlist');
  assert.equal(g.rows.length, 1);
  assert.equal(asked.length, 2);
  // Other heats never do: a roster is not the start list of a semi-final.
  const sf = await load({ event_id: 'e', graphic: 'startlist', phase: 'SF', group_no: 1 });
  assert.equal(sf.rows.length, 0);
});

test('stream.html: only a heat result has a time column, and names are escaped', () => {
  const { html: draw } = fromPage(
    [/const esc = [\s\S]*?\]\)\);\n/, /function affiliation\([\s\S]*?\n}/, /const fmtTime = [\s\S]*?;\n/,
     /function timeOrFault\([\s\S]*?\n}/, /function html\([\s\S]*?\n}/], ['html']);
  const info = { event_name: 'Men', competition_type: 'DOMESTIC', competition_country: 'FIN' };
  const row = { rank: 1, bib: '7', first_name: '<b>A</b>', last_name: 'B', club: 'C & D', time_ms: 61000 };
  const heat = draw({ layout: 'heat', title: 'SF — Heat 1' }, info, [row]);
  assert.match(heat, /1:01\.00/);
  assert.match(heat, /&lt;b&gt;A&lt;\/b&gt; B/);
  assert.match(heat, /C &amp; D/);
  for (const layout of ['startlist', 'final', 'lower-third'])
    assert.ok(!draw({ layout, title: 'x' }, info, [row]).includes('1:01.00'), `${layout} shows no time`);
});

test('the old overlay and control pages are gone and nothing links to them', () => {
  const old = /stream-(startlist|results)(-control)?\.html/;
  for (const f of fs.readdirSync(PUBLIC)) {
    assert.ok(!old.test(f), f);
    if (/\.(html|js|css)$/.test(f))
      assert.ok(!old.test(fs.readFileSync(path.join(PUBLIC, f), 'utf8')), `${f} mentions an old page`);
  }
});
