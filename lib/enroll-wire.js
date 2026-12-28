'use strict';

// lib/enroll-wire.js — organisation enrolment glue for kx-server.
//
// Attached next to the publisher, from server.js:
//
//     const { attachWebPublisher } = require('./lib/publisher-wire');
//     const { attachEnrollment }   = require('./lib/enroll-wire');
//     const web    = attachWebPublisher(db, routes);
//     const enroll = attachEnrollment(db, routes, notify);
//     ...
//     process.on('SIGTERM', () => enroll.stop());
//
// Adds:
//     POST   /api/web/enroll          apply for an organisation
//     POST   /api/web/enroll/verify   confirm the emailed code
//     POST   /api/web/enroll/resend   ask for a new code
//     GET    /api/web/enroll/status   what the Setup page renders from
//     DELETE /api/web/enroll          abandon a pending application
//
// State lives in the same server_setting table the publisher uses:
//     web_base_url          (existing, shared with the publisher)
//     web_org_key           (existing — written here instead of pasted)
//     web_org_id            the organisation we belong to
//     web_org_name          for display; the key itself is never shown
//     web_enrollment_token  write-only, cleared once the key arrives
//     web_enrollment_state  unconfigured|pending_email|active|failed
//     web_enrollment_note   last message for the UI
//
// The poller runs whenever an application is in flight, including after a
// restart: an address confirmed on someone's phone overnight is collected
// before anyone opens a browser in the morning.

const enrollApi = require('./enroll');

const POLL_INTERVAL_MS = 15000;
const POLL_GIVE_UP_MS = 72 * 3600 * 1000; // matches the website's token TTL

function getSetting(db, key) {
  return db.prepare('SELECT value FROM server_setting WHERE key = ?').get(key)?.value ?? null;
}

function setSetting(db, key, value) {
  if (value === null || value === undefined) {
    db.prepare('DELETE FROM server_setting WHERE key = ?').run(key);
    return;
  }
  db.prepare(
    `INSERT INTO server_setting (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
  ).run(key, String(value));
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {Record<string, Function>} routes
 * @param {(topic: string) => void} notify  SSE fan-out, so the Setup page
 *        refreshes itself when the key lands without being polled from the UI
 */
function attachEnrollment(db, routes, notify = () => {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS server_setting (
    key TEXT PRIMARY KEY, value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);

  let pollTimer = null;

  const clientInfo = () => ({
    app: 'kx-server',
    version: require('../package.json').version ?? 'dev'
  });

  const state = () => getSetting(db, 'web_enrollment_state') ?? 'unconfigured';

  function setState(next, note) {
    setSetting(db, 'web_enrollment_state', next);
    setSetting(db, 'web_enrollment_note', note ?? '');
    notify('competitions'); // the Setup page already reloads on this topic
  }

  // Used by DELETE, which serves two purposes: abandoning an application that
  // has not finished, and disconnecting one that has. The organisation key is
  // cleared in both cases — during an application there is none (apply()
  // refuses while a key is held), and afterwards removing it is the whole
  // point. Competitions keep their own api_key and stay on the website; they
  // simply stop being pushed to.
  function clearEnrollment() {
    for (const k of ['web_org_id', 'web_org_name', 'web_org_key',
      'web_enrollment_token', 'web_enrollment_state', 'web_enrollment_note']) {
      setSetting(db, k, null);
    }
  }

  // ------------------------------------------------------------------
  // Poller
  // ------------------------------------------------------------------
  async function pollOnce() {
    const token = getSetting(db, 'web_enrollment_token');
    const orgId = getSetting(db, 'web_org_id');
    const baseUrl = getSetting(db, 'web_base_url');
    if (!token || !orgId || !baseUrl) { stopPolling(); return; }

    try {
      const r = await enrollApi.status({ baseUrl, orgId, token });

      if (r.status !== 'active') return; // still waiting; keep the timer

      if (!r.org_key) {
        // Active but no key in the body means someone already collected it.
        // Nothing to retry — say so rather than spinning.
        setState('failed', 'The organisation key was already collected elsewhere. Enrol again to get a new one.');
        clearEnrollmentKeepNote();
        stopPolling();
        return;
      }

      // Store what came back, not what we asked for: the website may have
      // attached this application to an existing organisation.
      setSetting(db, 'web_org_key', r.org_key);
      setSetting(db, 'web_org_id', r.org_id ?? orgId);
      setSetting(db, 'web_org_name', r.name ?? '');
      setSetting(db, 'web_enrollment_token', null);
      setState('active', `Connected as ${r.name ?? 'this organisation'}.`);
      stopPolling();
    } catch (err) {
      if (['auth', 'gone'].includes(err.code)) {
        setState('failed', err.message);
        clearEnrollmentKeepNote();
        stopPolling();
        return;
      }
      // Network blips, 5xx, rate limits: the whole point of a poller is to
      // outlast them. Record the reason and try again in 15 s.
      setSetting(db, 'web_enrollment_note', err.message);
    }
  }

  function clearEnrollmentKeepNote() {
    setSetting(db, 'web_org_id', null);
    setSetting(db, 'web_enrollment_token', null);
  }

  function startPolling() {
    if (pollTimer) return;
    const startedAt = Date.now();
    pollTimer = setInterval(() => {
      if (Date.now() - startedAt > POLL_GIVE_UP_MS) {
        setState('failed', 'The enrolment expired before it was confirmed. Start again.');
        clearEnrollmentKeepNote();
        stopPolling();
        return;
      }
      pollOnce().catch(() => {});
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();
    pollOnce().catch(() => {});
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  // Resume across restarts.
  if (getSetting(db, 'web_enrollment_token')) startPolling();

  // ------------------------------------------------------------------
  // Routes
  // ------------------------------------------------------------------
  const on = (method, path, fn) => { routes[`${method} ${path}`] = fn; };

  /**
   * Apply. Also saves the website address, since the two are always entered
   * together and an address that fails here should not be left behind as the
   * publisher's target.
   *
   * body: { base_url, name, country, city, contact_name, contact_email }
   */
  on('POST', '/api/web/enroll', async (q, body) => {
    if (getSetting(db, 'web_org_key')) {
      throw new Error('This server is already connected to an organisation. Disconnect first.');
    }

    const baseUrl = String(body.base_url ?? getSetting(db, 'web_base_url') ?? '')
      .trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(baseUrl)) {
      throw new Error('Website address must start with http:// or https://');
    }

    const organization = {
      name: String(body.name ?? '').trim(),
      country: String(body.country ?? '').trim().toUpperCase(),
      city: String(body.city ?? '').trim(),
      contact_name: String(body.contact_name ?? '').trim(),
      contact_email: String(body.contact_email ?? '').trim()
    };
    if (organization.name.length < 2) throw new Error('Enter the name of the club or organisation');
    if (!/^[A-Z]{3}$/.test(organization.country)) throw new Error('Country must be a 3-letter code, e.g. FIN');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(organization.contact_email)) {
      throw new Error('Enter a valid contact email address');
    }

    const r = await enrollApi.apply({ baseUrl, organization, client: clientInfo() });

    setSetting(db, 'web_base_url', baseUrl);
    setSetting(db, 'web_org_id', r.org_id);
    setSetting(db, 'web_org_name', organization.name);
    setSetting(db, 'web_enrollment_token', r.enrollment_token);
    setState('pending_email', r.message ?? `Code sent to ${organization.contact_email}.`);
    startPolling();

    return { ok: true, status: 'pending_email', email: organization.contact_email };
  });

  on('POST', '/api/web/enroll/verify', async (q, body) => {
    const token = getSetting(db, 'web_enrollment_token');
    const orgId = getSetting(db, 'web_org_id');
    if (!token || !orgId) throw new Error('There is no enrolment waiting for a code.');

    await enrollApi.verify({
      baseUrl: getSetting(db, 'web_base_url'),
      orgId,
      token,
      emailCode: body.email_code
    });

    // Verified: the key is released on the next poll, usually immediately.
    await pollOnce();
    return { ok: true, status: state() };
  });

  on('POST', '/api/web/enroll/resend', async () => {
    const token = getSetting(db, 'web_enrollment_token');
    const orgId = getSetting(db, 'web_org_id');
    if (!token || !orgId) throw new Error('There is no enrolment waiting for a code.');

    await enrollApi.resend({ baseUrl: getSetting(db, 'web_base_url'), orgId, token });
    setSetting(db, 'web_enrollment_note', 'A new code is on its way.');
    return { ok: true };
  });

  /**
   * Everything the Setup page needs to render section 4, in one call.
   * Neither the organisation key nor the enrolment token is ever included —
   * only whether they exist.
   */
  on('GET', '/api/web/enroll/status', () => ({
    state: getSetting(db, 'web_org_key') ? 'active' : state(),
    web_base_url: getSetting(db, 'web_base_url'),
    org_name: getSetting(db, 'web_org_name'),
    org_key_set: !!getSetting(db, 'web_org_key'),
    org_key_hint: (getSetting(db, 'web_org_key') ?? '').slice(-4),
    note: getSetting(db, 'web_enrollment_note') ?? '',
    polling: !!pollTimer
  }));

  on('DELETE', '/api/web/enroll', async () => {
    const token = getSetting(db, 'web_enrollment_token');
    const orgId = getSetting(db, 'web_org_id');
    if (token && orgId) {
      // Best effort: freeing the application upstream lets the same address
      // apply again straight away, but a failure here must not strand the
      // local state.
      try {
        await enrollApi.cancel({ baseUrl: getSetting(db, 'web_base_url'), orgId, token });
      } catch { /* ignore */ }
    }
    stopPolling();
    clearEnrollment();
    notify('competitions');
    return { ok: true };
  });

  return { stop: stopPolling, pollOnce, startPolling };
}

module.exports = { attachEnrollment, getSetting, setSetting };
