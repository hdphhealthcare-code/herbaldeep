const { xpressbees } = require('../config/env');
const ApiError = require('../utils/ApiError');
const { reasonOf, networkReason } = require('../utils/reason');

const TIMEOUT_MS = 20000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Low-level Xpressbees HTTP client.
 * - Logs in with XPRESSBEES_EMAIL / XPRESSBEES_PASSWORD, caches the JWT and refreshes it before it expires
 * - Sends `Authorization: Bearer <token>`; on an auth failure (401/403/"unauthenticated") it logs in again once and retries
 * - Xpressbees answers { status: true, data } on success and { status: false, message } on failure
 * - Real HTTP status + response text are included in errors, so "Request failed" no longer hides the cause
 */
let cache = { token: null, exp: 0 };
let pending = null;

const isConfigured = () => Boolean(xpressbees.email && xpressbees.password);
const baseUrl = () => xpressbees.baseUrl.replace(/\/+$/, '');

const jwtExpiry = (token) => {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return payload.exp ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
};

const snippet = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 150);

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function request(method, path, { body, token } = {}) {
  let res;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.error('[xpressbees] network error:', err.code || err.name, err.message);
    throw new ApiError(502, `Could not reach Xpressbees: ${networkReason(err)}`);
  }

  const text = await res.text().catch(() => '');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* response was not JSON (HTML error page, empty body, etc.) */
  }
  return { res, json, text };
}

const failureMessage = (json) => reasonOf(json, ['message', 'errors', 'error', 'data'], 'Request failed');

// True when the token is rejected, whichever way Xpressbees says it
const authFailed = (res, json) =>
  res.status === 401 ||
  res.status === 403 ||
  (json &&
    !Array.isArray(json) &&
    json.status === false &&
    /unauth|token|expired|jwt/i.test(JSON.stringify(json.message || json)));

async function getToken(force = false) {
  if (!isConfigured()) {
    throw new ApiError(503, 'Xpressbees login is not configured. Add XPRESSBEES_EMAIL and XPRESSBEES_PASSWORD in backend/.env');
  }
  if (!force && cache.token && Date.now() < cache.exp - REFRESH_MARGIN_MS) return cache.token;

  if (!pending) {
    pending = (async () => {
      const { res, json, text } = await request('POST', '/users/login', {
        body: { email: xpressbees.email, password: xpressbees.password },
      });
      if (!json || json.status !== true || !json.data) {
        const why = json ? failureMessage(json) : snippet(text) || 'empty response';
        console.error(`[xpressbees] login failed: HTTP ${res.status} | ${why}`);
        cache = { token: null, exp: 0 };
        throw new ApiError(502, `Xpressbees login failed (HTTP ${res.status}): ${why}`);
      }
      cache = { token: json.data, exp: jwtExpiry(json.data) || Date.now() + 2 * 60 * 60 * 1000 };
      return cache.token;
    })().finally(() => { pending = null; });
  }
  return pending;
}

async function call(method, path, body) {
  let { res, json, text } = await request(method, path, { body, token: await getToken() });

  if (authFailed(res, json)) {
    cache = { token: null, exp: 0 };
    ({ res, json, text } = await request(method, path, { body, token: await getToken(true) }));
  }

  if (json === null) {
    console.error(`[xpressbees] invalid response on ${method} ${path}: HTTP ${res.status} | ${snippet(text)}`);
    throw new ApiError(502, `Xpressbees sent an invalid response (HTTP ${res.status}): ${snippet(text) || 'empty'}`);
  }

  // The NDR action API answers with an array of per-AWB results
  if (Array.isArray(json)) return json;
  if (json.status !== true) {
    throw new ApiError(res.status >= 500 ? 502 : 400, `Xpressbees: ${failureMessage(json)}`);
  }
  return json.data !== undefined ? json.data : json;
}

module.exports = {
  get: (path) => call('GET', path),
  post: (path, body) => call('POST', path, body),
  getToken,
  isConfigured,
  resetToken: () => { cache = { token: null, exp: 0 }; },
};