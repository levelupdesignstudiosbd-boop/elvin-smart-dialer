// MightyCall REST client. Port of the Apps Script helpers; keys come from edge-function secrets only.
import { digitsOf, normalizeE164, requireE164 } from './phone.js';

const URLS = {
  token: 'https://ccapi.mightycall.com/v4/auth/token',
  numbers: 'https://ccapi.mightycall.com/v4/api/phonenumbers',
  makeCall: 'https://ccapi.mightycall.com/v4/api/calls/makecall',
  calls: 'https://ccapi.mightycall.com/v4/api/calls?pageSize=50&skip=0',
};
const MATCH_WINDOW_MS = 15 * 60 * 1000;

const safeMessage = (parsed, raw) => {
  const m = parsed && typeof parsed === 'object' && (parsed.message || parsed.error_description || parsed.error || parsed.title || parsed.detail);
  return String(m || raw || 'No error details returned.').slice(0, 500);
};
const parseJson = (body, label) => {
  try { return body ? JSON.parse(body) : {}; } catch { throw new Error(`${label} returned a non-JSON response.`); }
};

export function extractCallId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of ['id', 'callId', 'CallId', 'guid', 'Guid']) if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
  for (const k of ['data', 'result', 'call', 'Call']) {
    if (obj[k] && typeof obj[k] === 'object') { const n = extractCallId(obj[k]); if (n) return n; }
  }
  return '';
}

const canOriginate = (n) => !!n && typeof n === 'object' && n.isEnabled !== false && n.enabled !== false &&
  n.mayCall !== false && n.canOriginate !== false && n.doNotOriginate !== true && !!normalizeE164(n.number);

const listNumbers = (res) => {
  const root = res && res.data !== undefined ? res.data : res;
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  return [root.phoneNumbers, root.numbers, root.items, root.results, root.data?.phoneNumbers, root.data?.numbers, root.result?.phoneNumbers]
    .find(Array.isArray) || [];
};

/** user = { id, mightycall_key_secret }. Tokens are cached per isolate until shortly before expiry. */
export function createMightyCall({ getEnv, fetchFn = fetch }) {
  const tokens = new Map();

  async function token(user, force = false) {
    const apiKey = getEnv('MIGHTYCALL_API_KEY');
    if (!apiKey) throw new Error('MIGHTYCALL_API_KEY is not set in the edge function secrets.');
    const secretName = user.mightycall_key_secret || `MIGHTYCALL_USER_KEY_${String(user.username || user.id).toUpperCase()}`;
    const userKey = getEnv(secretName);
    if (!userKey) throw new Error(`MightyCall User Key is not configured for ${user.full_name || user.username}. Add the secret ${secretName}.`);
    const cached = tokens.get(user.id);
    if (!force && cached && cached.exp > Date.now()) return cached.token;
    const res = await fetchFn(URLS.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-api-key': apiKey },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: apiKey, client_secret: userKey }),
    });
    const raw = await res.text();
    const out = parseJson(raw, 'MightyCall authentication');
    if (!res.ok) throw new Error(`MightyCall authentication failed. HTTP ${res.status}: ${safeMessage(out, raw)}`);
    if (!out.access_token) throw new Error('MightyCall authentication response did not contain an access token.');
    const ttl = Math.min(21600, Math.max(60, (Number(out.expires_in) || 86400) - 300));
    tokens.set(user.id, { token: out.access_token, exp: Date.now() + ttl * 1000 });
    return out.access_token;
  }

  async function request(url, init, user) {
    const apiKey = getEnv('MIGHTYCALL_API_KEY');
    const send = async (t) => fetchFn(url, { ...init, headers: { ...(init?.headers || {}), 'x-api-key': apiKey, authorization: `Bearer ${t}` } });
    let res = await send(await token(user));
    if (res.status === 401) res = await send(await token(user, true)); // cached token was revoked: refresh once
    const raw = await res.text();
    const parsed = parseJson(raw, 'MightyCall API');
    if (!res.ok) throw new Error(`MightyCall API request failed. HTTP ${res.status}: ${safeMessage(parsed, raw)}`);
    if (parsed && parsed.isSuccess === false) throw new Error(`MightyCall rejected the request: ${safeMessage(parsed, raw)}`);
    return parsed;
  }

  /**
   * All business numbers; unless the user may use every number, only those the supervisor assigned.
   * @param {any} user
   * @param {{ assigned?: string[], all?: boolean }} [opts]
   */
  async function callerIds(user, { assigned = /** @type {string[]} */ ([]), all = false } = {}) {
    const res = await request(URLS.numbers, { method: 'GET' }, user);
    const seen = new Set();
    let numbers = listNumbers(res).map((item) => {
      const phone = normalizeE164(item?.number);
      if (!phone || seen.has(phone)) return null;
      seen.add(phone);
      return {
        number: phone,
        label: String(item.label || item.description || item.name || '').trim(),
        isPrimary: item.isPrimary === true,
        isEnabled: item.isEnabled !== false && item.enabled !== false,
        canCall: canOriginate(item),
        isTollFree: item.isTollFree === true,
        isInternational: item.isInternational === true,
      };
    }).filter(Boolean).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
    if (!all) {
      const allowed = new Set(assigned.map(digitsOf));
      numbers = numbers.filter((n) => allowed.has(digitsOf(n.number)));
    }
    return numbers;
  }

  const makeCall = (user, from, to) => request(URLS.makeCall, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from: requireE164(from, 'Caller ID'), to: requireE164(to, 'Lead phone number') }),
  }, user);

  async function recentCalls(user) {
    const res = await request(URLS.calls, { method: 'GET' }, user);
    const calls = Array.isArray(res?.data?.calls) ? res.data.calls : [];
    return calls.sort((a, b) => new Date(b.dateTimeUtc || 0) - new Date(a.dateTimeUtc || 0));
  }

  return { callerIds, makeCall, recentCalls };
}

/** The stored selection if still usable, else the primary, else the first usable number. */
export function pickCallerId(numbers, stored) {
  const want = digitsOf(normalizeE164(stored));
  const usable = numbers.filter((n) => n.canCall);
  return (usable.find((n) => digitsOf(n.number) === want) || usable.find((n) => n.isPrimary))?.number || '';
}

// Compare numbers as E.164 digits, so "202-555-0101" (as typed in the Sheet) equals "+12025550101" (as MightyCall reports it).
const e164Digits = (p) => digitsOf(normalizeE164(p) || p);

const normalizedCallStatus = (call) => String(call && (call.callStatus || call.status) || "")
  .toLowerCase().replace(/[_-]+/g, " ").trim();

/** True only for a final call record; a ringing/dialing/connected live call stays active. */
export function isCallTerminal(call) {
  const status = normalizedCallStatus(call);
  if (["missed", "no answer", "failed", "canceled", "cancelled", "dropped", "completed", "complete", "ended", "call ended", "voicemail", "rejected", "busy"].includes(status)) return true;
  const duration = Number(call && (call.duration ?? call.callDuration));
  if (["connected", "answered"].includes(status)) return Number.isFinite(duration) && duration > 0;
  if (Number.isFinite(duration) && duration > 0 && !["ringing", "dialing", "in progress", "initiated", "call started"].includes(status)) return true;
  return false;
}

/** Indicates the agent/device leg is connected while the call is still active. */
export function isCallConnected(call) {
  const status = normalizedCallStatus(call);
  const participantConnected = Array.isArray(call && call.called) && call.called.some((p) => p && p.isConnected === true);
  return !isCallTerminal(call) && (participantConnected || ["connected", "answered", "call started", "in progress"].includes(status));
}

/** Does this MightyCall call record belong to the lead we dialled? lead = dashboard lead JSON. */
export function callMatchesLead(call, lead, fromNumber) {
  if (!call || String(call.direction || '').toLowerCase() !== 'outgoing') return false;
  const id = extractCallId(call);
  if (lead.callId && id && String(lead.callId) === String(id)) return true;
  if (e164Digits(call.businessNumber) !== e164Digits(fromNumber)) return false;
  const allowed = (lead.phoneOptions || []).map((o) => e164Digits(o.normalized || o.number)).filter(Boolean);
  const called = Array.isArray(call.called) ? call.called : [];
  if (!called.some((p) => allowed.includes(e164Digits(p?.phone)))) return false;
  const when = new Date(call.dateTimeUtc || '').getTime();
  const started = new Date(lead.lastDialed || '').getTime();
  return Number.isFinite(when) && Number.isFinite(started) && Math.abs(when - started) <= MATCH_WINDOW_MS;
}
