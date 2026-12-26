const { shadowfax: cfg } = require('../config/env');
const ApiError = require('../utils/ApiError');
const { reasonOf, networkReason } = require('../utils/reason');

// Shadowfax forward logistics API (https://developer.shadowfax.in). Auth: static token. Never throws 401 to the CRM.
const isConfigured = () => Boolean(cfg.token);
const fail = (data, res) => reasonOf(data, ['errors', 'error', 'responseMsg', 'detail', 'message'], `HTTP ${res?.status || 200}`);

async function call(method, path, body) {
  if (!isConfigured()) throw new ApiError(503, 'Shadowfax is not configured. Add SHADOWFAX_API_TOKEN in backend/.env and restart the server');
  let res;
  try {
    res = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: { Authorization: `Token ${cfg.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    throw new ApiError(502, `Could not reach Shadowfax: ${networkReason(err)}`);
  }
  if (res.status === 401 || res.status === 403) throw new ApiError(502, 'Shadowfax rejected the API token. Check SHADOWFAX_API_TOKEN and that SHADOWFAX_BASE_URL matches it (staging / production)');
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (data === null) throw new ApiError(502, `Shadowfax sent an unexpected response (HTTP ${res.status})`);
  // Business rejections come back as HTTP 200 with message "Failure"
  if (!res.ok || String(data.message).toLowerCase() === 'failure') throw new ApiError(res.status >= 500 ? 502 : 400, `Shadowfax: ${fail(data, res)}`);
  return data;
}

module.exports = {
  isConfigured,
  serviceability: (service, pincodes) => call('GET', `/v1/clients/serviceability/?${new URLSearchParams({ service, pincodes })}`),
  rate: (body) => call('POST', '/v1/clients/rate_calculator/', body),
  book: (body) => call('POST', '/v3/clients/orders/', body),
  track: (awb) => call('GET', `/v4/clients/orders/${encodeURIComponent(awb)}/track/`),
  cancel: (body) => call('POST', '/v3/clients/orders/cancel/', body),
  update: (body) => call('POST', '/v3/clients/order_update/', body),
  label: (awb) => call('POST', '/client/generate_label/', { awb_number: awb, file_type: 'pdf' }),
};
