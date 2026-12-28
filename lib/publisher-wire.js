'use strict';

// lib/publisher-wire.js — glue between kx-server and the KX-Web publisher.
//
// One call in server.js attaches everything:
//
//     const { attachWebPublisher } = require('./lib/publisher-wire');
//     const web = attachWebPublisher(db, routes);
//     ...
//     function notify(topic) { ...SSE... ; web.onNotify(topic); }
//
// How it works:
//  * Piggybacks on the existing notify(topic) change signal. On 'results' /
//    'athletes' topics it finds phases dirty since the last check via the
//    updated_at columns (schema was designed for exactly this) and pushes
//    full snapshots of only those phases. 'competitions'/'events' topics
//    push competition metadata.
//  * Web settings live where the spec put them: competition.api_key, plus
//    competition_setting keys 'web_base_url' and 'web_org_key'.
//  * Publishing a competition is an INTENT (competition.publish_to_web), not
//    an achieved state (competition.api_key). Ticking the box is a local
//    write that always succeeds; reconcilePublishing() then registers the
//    competition upstream, retrying with backoff until it works. A website
//    that is down at 08:55 is a line in the UI, not an error in the Chief's
//    lap twenty minutes before the first start.
//  * Adds Chief-of-Scoring routes:
//      POST /api/web/publish    tick/untick one competition (the UI uses this)
//      POST /api/web/register   create the competition on KX-Web (org key),
//                               stores the returned api_key
//      POST /api/web/sync-now   full re-sync
//      POST /api/web/publish-official  push one phase with status=official
//      GET  /api/web/status     publisher queue/sync state for the UI
//  * Writes outcomes to the existing sync_log table (OK / FAILED).

const { uuid } = require('./db');
const { Publisher } = require('./publisher');
const payloads = require('./publisher-payloads');
const { registerCompetition } = require('./register');

// Website settings are SERVER-WIDE: one public website serves all
// competitions of this installation. Only the api_key is per-competition.
function getServerSetting(db, key) {
  return db.prepare('SELECT value FROM server_setting WHERE key = ?').get(key)?.value ?? null;
}

function setServerSetting(db, key, value) {
  db.prepare(
    `INSERT INTO server_setting (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
  ).run(key, value);
}

function logSync(db, competitionId, status, message) {
  db.prepare(
    `INSERT INTO sync_log (sync_id, competition_id, finished_at, status, message)
     VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?, ?)`
  ).run(uuid(), competitionId, status, String(message).slice(0, 500));
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {Record<string, Function>} routes
 * @param {(topic: string) => void} [notify]  SSE fan-out, so a registration
 *        that completes in the background refreshes the Setup page. Optional:
 *        omitting it costs only the live refresh.
 */
function attachWebPublisher(db, routes, notify = () => {}) {
  // Lazy upgrade: kx.db files created before this feature get the table now
  db.exec(`CREATE TABLE IF NOT EXISTS server_setting (
    key TEXT PRIMARY KEY, value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);

  // Lazy upgrade: the publish intent column.
  if (!db.prepare('PRAGMA table_info(competition)').all()
        .some((c) => c.name === 'publish_to_web')) {
    db.exec('ALTER TABLE competition ADD COLUMN publish_to_web INTEGER NOT NULL DEFAULT 0');
    // Anything already registered was published deliberately. Without this
    // backfill, upgrading the software would silently stop every competition
    // currently on the website.
    db.exec('UPDATE competition SET publish_to_web = 1 WHERE api_key IS NOT NULL');
  }

  /** @type {Map<string, {publisher: import('./publisher').Publisher, watermark: string}>} */
  const active = new Map(); // competition_id -> state

  const nowIso = () => new Date().toISOString();

  function ensurePublisher(competitionId) {
    let state = active.get(competitionId);
    if (state) return state;

    const comp = db.prepare(
      'SELECT competition_id, api_key FROM competition WHERE competition_id = ?'
    ).get(competitionId);
    const baseUrl = getServerSetting(db, 'web_base_url');
    if (!comp?.api_key || !baseUrl) return null; // web publishing not configured

    const publisher = new Publisher({
      baseUrl,
      apiKey: comp.api_key,
      buildCompetition: () => payloads.buildCompetitionSync(db, competitionId),
      buildPhase: (eventId, webPhase) => payloads.buildPhaseSync(db, eventId, webPhase),
      buildFull: () => payloads.buildFullSync(db, competitionId)
    });
    publisher.on('published', (e) => logSync(db, competitionId, 'OK', `${e.target}: ${e.updated} rows`));
    publisher.on('stalled', (e) => logSync(db, competitionId, 'FAILED', `${e.target}: ${e.attempts} attempts`));
    publisher.on('auth-error', () => logSync(db, competitionId, 'FAILED', 'API key rejected (401)'));
    publisher.on('error', (e) => logSync(db, competitionId, 'FAILED', `${e.target}: ${e.error}`));
    publisher.start();

    state = { publisher, watermark: nowIso() };
    active.set(competitionId, state);
    return state;
  }

  // Registered AND wanted. Unticking takes effect on the next notify without
  // anything having to be torn down.
  function configuredCompetitions() {
    if (!getServerSetting(db, 'web_base_url')) return [];
    return db.prepare(
      'SELECT competition_id FROM competition WHERE api_key IS NOT NULL AND publish_to_web = 1'
    ).all().map((r) => r.competition_id);
  }

  // ------------------------------------------------------------------
  // notify() hook — call from server.js on every topic
  // ------------------------------------------------------------------
  /**
   * @param {string} topic
   * @param {{deletedEventId?: string, deletedEventCode?: string}} [detail]
   *        set by DELETE /api/events so queued pushes for a now-deleted event
   *        can be dropped before the competition snapshot removes it upstream.
   */
  function onNotify(topic, detail) {
    if (!['results', 'athletes', 'events', 'competitions'].includes(topic)) return;

    // A competition may have just been ticked, or the club may have just
    // finished enrolling — either way there may now be something to register.
    if (topic === 'competitions') reconcilePublishing().catch(() => {});

    for (const competitionId of configuredCompetitions()) {
      const state = ensurePublisher(competitionId);
      if (!state) continue;

      // Do this first: a pending phase push for the deleted event would throw
      // on build, and a queued one would fight the pruning on the website.
      if (detail?.deletedEventId) {
        state.publisher.forgetEvent(detail.deletedEventId);
      }

      if (topic === 'competitions' || topic === 'events') {
        state.publisher.publishCompetition();
      }
      if (topic === 'results' || topic === 'athletes' || topic === 'events') {
        const since = state.watermark;
        state.watermark = nowIso();
        try {
          for (const { eventId, webPhase } of payloads.dirtyPhases(db, competitionId, since)) {
            state.publisher.publishPhase(eventId, webPhase);
          }
        } catch (e) {
          logSync(db, competitionId, 'FAILED', `dirty-scan: ${e.message}`);
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // Chief of Scoring routes
  // ------------------------------------------------------------------
  const on = (method, path, fn) => { routes[`${method} ${path}`] = fn; };

  // Server-wide website configuration (the same website for all competitions).
  // The org key is write-only: never echoed back to the browser.
  on('GET', '/api/web/settings', () => ({
    web_base_url: getServerSetting(db, 'web_base_url'),
    org_key_set: !!getServerSetting(db, 'web_org_key')
  }));

  on('POST', '/api/web/settings', (q, body) => {
    if (body.web_base_url !== undefined) {
      const u = String(body.web_base_url).trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\//.test(u)) {
        throw new Error('Website address must start with http:// or https://');
      }
      setServerSetting(db, 'web_base_url', u);
      // publishers cache the URL — rebuild on next use
      for (const st of active.values()) st.publisher.stop();
      active.clear();
    }
    if (body.org_key) setServerSetting(db, 'web_org_key', String(body.org_key).trim());
    return { ok: true };
  });

  // ------------------------------------------------------------------
  // Registration and the reconciler
  // ------------------------------------------------------------------

  /**
   * Register one competition on KX-Web and store the returned api_key.
   * The body of the old POST /api/web/register, lifted out so both that
   * route and the background reconciler use exactly the same code path.
   *
   * @param {{baseUrl?: string, orgKey?: string}} [override] only the route
   *        passes these; the reconciler always uses the stored settings.
   */
  async function registerOne(competitionId, override = {}) {
    const comp = db.prepare(
      `SELECT competition_id, competition_name, country, location, start_date,
              end_date, time_zone, type, api_key
         FROM competition WHERE competition_id = ?`
    ).get(competitionId);
    if (!comp) throw new Error('Competition not found');
    if (comp.api_key) throw new Error('Already registered — the website API key is set.');

    const baseUrl = override.baseUrl ?? getServerSetting(db, 'web_base_url');
    const orgKey = override.orgKey ?? getServerSetting(db, 'web_org_key');
    if (!baseUrl || !orgKey) {
      throw new Error('Connect this club to the website first (Publish to website).');
    }

    const { api_key, slug, public_url } = await registerCompetition({
      baseUrl,
      orgKey,
      competition: {
        competition_id: comp.competition_id,
        name: comp.competition_name,
        country: comp.country,
        location: comp.location ?? '',
        start_date: comp.start_date,
        end_date: comp.end_date,
        time_zone: comp.time_zone,
        comp_type: { DOMESTIC: 'Domestic', INTERNATIONAL: 'International', MIXED: 'Mixed' }[comp.type] ?? 'Domestic'
      }
    });

    db.prepare('UPDATE competition SET api_key = ? WHERE competition_id = ?')
      .run(api_key, comp.competition_id);
    if (override.baseUrl) setServerSetting(db, 'web_base_url', baseUrl);
    if (override.orgKey) setServerSetting(db, 'web_org_key', orgKey);
    logSync(db, comp.competition_id, 'OK', `registered as ${slug}`);

    // First full push so the site is populated immediately. Deliberately not
    // awaited and deliberately swallowed: the competition is registered
    // either way, and the normal dirty-phase mechanism catches up on the next
    // change.
    const state = ensurePublisher(comp.competition_id);
    if (state) state.publisher.publishFull().catch(() => {});

    return { slug, public_url };
  }

  /**
   * Retry schedule for registrations that failed for a transient reason.
   * In memory on purpose: sync_log already carries the durable record, and a
   * restart should retry at once — someone who has just rebooted the laptop
   * has usually just fixed the network.
   */
  const backoff = (() => {
    const STEPS_MS = [5000, 15000, 60000, 300000];
    /** @type {Map<string, {until: number, step: number, error: string}>} */
    const state = new Map();
    return {
      blocked: (id) => (state.get(id)?.until ?? 0) > Date.now(),
      fail(id, err) {
        const step = Math.min((state.get(id)?.step ?? -1) + 1, STEPS_MS.length - 1);
        state.set(id, { until: Date.now() + STEPS_MS[step], step, error: err.message });
      },
      clear: (id) => state.delete(id),
      error: (id) => state.get(id)?.error ?? null,
      retryAt: (id) => state.get(id)?.until ?? null
    };
  })();

  let reconciling = false;

  /**
   * Move state toward intent: register every competition the Chief has ticked
   * that does not yet have a key. Never throws — it runs in the background,
   * and nothing upstream of it wants to know.
   */
  async function reconcilePublishing() {
    if (reconciling) return;              // notify() can fire in bursts
    if (!getServerSetting(db, 'web_org_key')) return;   // club not connected
    reconciling = true;
    try {
      const wanted = db.prepare(
        'SELECT competition_id FROM competition WHERE publish_to_web = 1 AND api_key IS NULL'
      ).all();

      for (const { competition_id } of wanted) {
        if (backoff.blocked(competition_id)) continue;
        try {
          await registerOne(competition_id);
          backoff.clear(competition_id);
          notify('competitions');
        } catch (err) {
          logSync(db, competition_id, 'FAILED', err.message);
          if (err.permanent) {
            // The same request would fail the same way forever. Clear the
            // intent so the checkbox reflects reality, and leave the reason
            // where the Chief will see it.
            db.prepare('UPDATE competition SET publish_to_web = 0 WHERE competition_id = ?')
              .run(competition_id);
            backoff.clear(competition_id);
            notify('competitions');
          } else {
            backoff.fail(competition_id, err);
          }
        }
      }

      // Anything still wanted is waiting on a timer; wake up for it.
      scheduleNextReconcile();
    } finally {
      reconciling = false;
    }
  }

  let reconcileTimer = null;

  function scheduleNextReconcile() {
    const pending = db.prepare(
      'SELECT competition_id FROM competition WHERE publish_to_web = 1 AND api_key IS NULL'
    ).all();
    if (reconcileTimer) clearTimeout(reconcileTimer);
    reconcileTimer = null;
    if (pending.length === 0) return;

    const next = Math.min(...pending.map((p) => backoff.retryAt(p.competition_id) ?? 0));
    const delay = Math.max(1000, next - Date.now());
    reconcileTimer = setTimeout(() => reconcilePublishing().catch(() => {}), delay);
    reconcileTimer.unref?.();
  }

  // Catch up on anything left ticked-but-unregistered by a previous run: a
  // website that was down last night may well be up now, and nobody should
  // have to remember to press anything.
  setTimeout(() => reconcilePublishing().catch(() => {}), 0).unref?.();

  // ------------------------------------------------------------------
  // Routes
  // ------------------------------------------------------------------

  /**
   * The publish checkbox. body: { competition_id, publish: true|false }
   *
   * Returns immediately in every case. Registration, if needed, happens in
   * the background and the Setup page picks it up on the next 'competitions'
   * notify.
   */
  on('POST', '/api/web/publish', async (q, body) => {
    const comp = db.prepare(
      'SELECT competition_id, api_key FROM competition WHERE competition_id = ?'
    ).get(body.competition_id);
    if (!comp) throw new Error('Competition not found');

    const publish = body.publish !== false;
    if (publish && !getServerSetting(db, 'web_org_key')) {
      throw new Error('Connect this club to the website first (Publish to website).');
    }

    db.prepare('UPDATE competition SET publish_to_web = ? WHERE competition_id = ?')
      .run(publish ? 1 : 0, comp.competition_id);
    backoff.clear(comp.competition_id);

    // Carry the new visibility upstream. This is the one place the publisher's
    // 2-second debounce is wrong: publishCompetition() would leave the Chief
    // looking at a page that still says "hidden from spectators" while the
    // website has not been told yet. Unlike registration, this is a deliberate
    // act whose entire purpose is the remote effect, so it is worth waiting
    // one request for — and worth reporting honestly when it does not land.
    let pushed = null;
    if (comp.api_key) {
      const state = ensurePublisher(comp.competition_id);
      if (state) {
        try {
          await state.publisher._send(
            'competition', '/api/v1/competition',
            JSON.stringify(payloads.buildCompetitionSync(db, comp.competition_id))
          );
          pushed = true;
          logSync(db, comp.competition_id, 'OK',
            publish ? 'publishing resumed' : 'hidden from the website');
        } catch (err) {
          // The intent is already stored, so nothing is lost: the next
          // competition snapshot carries it. Say so rather than claiming a
          // change that spectators cannot see yet.
          pushed = false;
          logSync(db, comp.competition_id, 'FAILED',
            `visibility change not delivered: ${err.message}`);
        }
      }
    }

    reconcilePublishing().catch(() => {});   // not awaited: see the doc above
    notify('competitions');

    return { ok: true, publish, registered: !!comp.api_key, pushed };
  });

  // Create the competition on KX-Web and store the returned api_key.
  // Superseded by POST /api/web/publish for UI use, kept because it is part
  // of the published API surface. Unlike the checkbox this is synchronous and
  // reports registration failures directly to the caller.
  // body: { competition_id, base_url, org_key }
  on('POST', '/api/web/register', async (q, body) => {
    const { slug, public_url } = await registerOne(body.competition_id, {
      baseUrl: body.base_url,
      orgKey: body.org_key
    });
    db.prepare('UPDATE competition SET publish_to_web = 1 WHERE competition_id = ?')
      .run(body.competition_id);
    notify('competitions');
    return { ok: true, slug, public_url };
  });

  on('POST', '/api/web/sync-now', async (q, body) => {
    const state = ensurePublisher(body.competition_id);
    if (!state) throw new Error('Web publishing is not configured for this competition (register first).');
    const r = await state.publisher.publishFull();
    return { ok: true, updated: r.updated ?? 0 };
  });

  // Explicit officialness — a jury decision, not derived from data
  on('POST', '/api/web/publish-official', async (q, body) => {
    const state = ensurePublisher(body.competition_id);
    if (!state) throw new Error('Web publishing is not configured for this competition.');
    const snapshot = payloads.buildPhaseSync(
      db, body.event_id, payloads.toWebPhase(body.phase), { status: 'official' }
    );
    const r = await state.publisher._send(
      `phase:${body.event_id}:${payloads.toWebPhase(body.phase)}`,
      '/api/v1/phase',
      JSON.stringify(snapshot)
    );
    return { ok: true, updated: r.updated ?? 0 };
  });

  on('GET', '/api/web/status', (q) => {
    const state = q.competition_id ? active.get(q.competition_id) : null;
    const comp = q.competition_id
      ? db.prepare(
          'SELECT api_key, publish_to_web FROM competition WHERE competition_id = ?'
        ).get(q.competition_id)
      : null;
    return {
      configured: q.competition_id ? configuredCompetitions().includes(q.competition_id) : false,
      // The four states the UI renders: intent, achieved state, and why the
      // two differ when they do.
      publish_to_web: comp ? comp.publish_to_web === 1 : false,
      registered: !!comp?.api_key,
      pending: !!(comp && comp.publish_to_web === 1 && !comp.api_key),
      last_error: q.competition_id ? backoff.error(q.competition_id) : null,
      publisher: state ? state.publisher.status() : null,
      last_syncs: q.competition_id
        ? db.prepare(
            `SELECT started_at, finished_at, status, message FROM sync_log
              WHERE competition_id = ? ORDER BY started_at DESC LIMIT 10`
          ).all(q.competition_id)
        : []
    };
  });

  /**
   * Optional: remove one event from the website NOW instead of waiting for the
   * debounced competition snapshot. Not called automatically — kx-web prunes
   * events missing from every /api/v1/competition and /api/v1/full push, so
   * this is a latency optimisation, never the thing correctness rests on.
   * Requires the /api/v1/event/delete route on kx-web.
   */
  function deleteEventOnWeb(competitionId, eventCode) {
    const state = ensurePublisher(competitionId);
    if (!state || !eventCode) return;
    state.publisher.deleteEvent(eventCode).catch(() => {
      /* the next snapshot prunes it anyway */
    });
  }

  function stop() {
    if (reconcileTimer) clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }

  return { onNotify, ensurePublisher, deleteEventOnWeb, reconcilePublishing, stop };
}

module.exports = { attachWebPublisher };

