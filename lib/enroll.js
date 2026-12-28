'use strict';

/**
 * Organisation enrolment from kx-server — the client half of KX-Web's
 * /api/v1/organizations endpoints.
 *
 * Replaces the manual step this used to require: a site admin running a CLI
 * script and emailing a 60-character key to the Chief of Scoring. Now:
 *
 *   1. apply()   — push club name, country, city, contact address.
 *                  KX-Web mails a 6-digit code and returns an enrolment token.
 *   2. verify()  — the Chief types the code (or clicks the link in the mail).
 *   3. status()  — polled every 15 s. The first call after the application
 *                  becomes active returns the organisation key, ONCE.
 *
 * The organisation key is never displayed and never typed. It goes straight
 * into server_setting.web_org_key, which is where the existing publisher and
 * registerCompetition() already look for it.
 *
 * Sibling of register.js and deliberately shaped the same way, including the
 * error mapping: a 404 here is not a failure but a fact about the website —
 * it does not offer self-service enrolment, so the manual paste field is the
 * answer.
 */

const DEFAULT_TIMEOUT_MS = 10000;

class EnrollError extends Error {
  /** @param {{status?: number, code?: string}} [opts] */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'EnrollError';
    this.status = opts.status ?? 0;
    // 'unsupported' | 'rate_limited' | 'bad_code' | 'gone' | 'auth' | 'http'
    this.code = opts.code ?? 'http';
  }
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl  e.g. https://example.fi/kx-results
 * @param {string} [opts.token]  enrolment token for authenticated calls
 * @param {string} opts.method
 * @param {string} opts.path
 * @param {object} [opts.body]
 * @param {number} [opts.timeoutMs]
 */
async function call({ baseUrl, token, method, path, body, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!baseUrl) throw new EnrollError('The website address is not set');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const endpoint = baseUrl.replace(/\/+$/, '') + path;

  let res;
  try {
    res = await fetch(endpoint, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
  } catch (err) {
    throw new EnrollError(
      err.name === 'AbortError'
        ? 'The website did not answer in time. Check the address and the network.'
        : `Could not reach ${endpoint}: ${err.message}`
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text().catch(() => '');
  let data = {};
  try { data = JSON.parse(text); } catch { /* HTML error page, empty body, … */ }

  if (res.ok || res.status === 202) return data;

  const detail = data.error ?? (text ? text.slice(0, 160) : 'no response body');

  if (res.status === 404) {
    // Two very different causes, one status. Say both — the base URL being
    // short of its subdirectory is by far the most common setup mistake.
    throw new EnrollError(
      'This website does not offer automatic enrolment. Either the address is ' +
      'incomplete (it must include the full path, e.g. https://example.fi/kx-results, ' +
      'not just https://example.fi), or the site is older than this feature — ' +
      'in that case ask the site administrator for an organisation key and enter ' +
      'it under Advanced.',
      { status: 404, code: 'unsupported' }
    );
  }
  if (res.status === 429) {
    throw new EnrollError(
      'The website is refusing further applications from here for now. ' + detail,
      { status: 429, code: 'rate_limited' }
    );
  }
  if (res.status === 410) {
    throw new EnrollError(
      'This application was already completed and its key collected. ' +
      'Start again to receive a new one.',
      { status: 410, code: 'gone' }
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new EnrollError(
      'The enrolment has expired or is no longer valid. Start again.',
      { status: res.status, code: 'auth' }
    );
  }
  if (res.status === 422) {
    throw new EnrollError(detail, { status: 422, code: 'bad_code' });
  }
  if (res.status === 400 && /https/i.test(detail)) {
    throw new EnrollError(
      'The website requires an https:// address for enrolment, because the ' +
      'organisation key travels over this connection.',
      { status: 400, code: 'http' }
    );
  }

  throw new EnrollError(`Enrolment failed (HTTP ${res.status}): ${detail}`, { status: res.status });
}

/**
 * Apply for an organisation.
 * @returns {Promise<{org_id: string, status: string, enrollment_token: string,
 *                    poll_after_seconds: number, message: string}>}
 */
async function apply({ baseUrl, organization, client, timeoutMs }) {
  for (const f of ['name', 'country', 'contact_email']) {
    if (!organization?.[f]) throw new EnrollError(`organization.${f} is required`);
  }
  return call({
    baseUrl,
    method: 'POST',
    path: '/api/v1/organizations',
    body: { ...organization, client },
    timeoutMs
  });
}

/** Confirm the contact address with the 6-digit code. */
async function verify({ baseUrl, orgId, token, emailCode, timeoutMs }) {
  return call({
    baseUrl,
    token,
    method: 'POST',
    path: `/api/v1/organizations/${encodeURIComponent(orgId)}/verify`,
    body: { email_code: String(emailCode).replace(/\D/g, '') },
    timeoutMs
  });
}

/** Ask for a fresh code. */
async function resend({ baseUrl, orgId, token, timeoutMs }) {
  return call({
    baseUrl,
    token,
    method: 'POST',
    path: `/api/v1/organizations/${encodeURIComponent(orgId)}/resend`,
    timeoutMs
  });
}

/**
 * Poll. Carries `org_key` exactly once, on the first call after the
 * application turns active.
 *
 * `org_id` in the response may differ from the one we applied with: the
 * website may have attached this application to an existing organisation.
 * Callers must store what comes back, not what they sent.
 *
 * @returns {Promise<{status: string, org_id: string, name: string,
 *                    org_key?: string, poll_after_seconds?: number}>}
 */
async function status({ baseUrl, orgId, token, timeoutMs }) {
  return call({
    baseUrl,
    token,
    method: 'GET',
    path: `/api/v1/organizations/${encodeURIComponent(orgId)}`,
    timeoutMs
  });
}

/** Abandon a pending application so the address is free to try again. */
async function cancel({ baseUrl, orgId, token, timeoutMs }) {
  return call({
    baseUrl,
    token,
    method: 'DELETE',
    path: `/api/v1/organizations/${encodeURIComponent(orgId)}`,
    timeoutMs
  });
}

module.exports = { apply, verify, resend, status, cancel, EnrollError };
