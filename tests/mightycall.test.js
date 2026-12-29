import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callMatchesLead, createMightyCall, extractCallId, isCallConnected, isCallTerminal, pickCallerId } from '../supabase/functions/_shared/mightycall.js';

const ENV = { MIGHTYCALL_API_KEY: 'api', MIGHTYCALL_USER_KEY_ARSLAN: 'ukey' };
const user = { id: 'u1', username: 'arslan', full_name: 'Arslan', mightycall_key_secret: 'MIGHTYCALL_USER_KEY_ARSLAN' };
const json = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });

function fakeFetch(routes) {
  const log = [];
  const fn = async (url, init = {}) => { log.push({ url, init }); const r = routes(url, init, log); return r; };
  fn.log = log;
  return fn;
}
const numbersBody = { data: { phoneNumbers: [
  { number: '+13055550000', label: 'Main', isPrimary: true },
  { number: '(305) 555-0001', label: 'Sales' },
  { number: '+13055550002', label: 'Disabled', isEnabled: false },
  { number: '+13055550000', label: 'Duplicate' },
  { number: 'junk' },
] } };

test('callerIds: only supervisor-assigned numbers, de-duplicated, flags disabled ones', async () => {
  const f = fakeFetch((url) => url.endsWith('/token') ? json(200, { access_token: 't', expires_in: 3600 }) : json(200, numbersBody));
  const mc = createMightyCall({ getEnv: (k) => ENV[k], fetchFn: f });
  const mine = await mc.callerIds(user, { assigned: ['+13055550001', '+13055550002'] });
  assert.deepEqual(mine.map((n) => [n.number, n.canCall]), [['+13055550001', true], ['+13055550002', false]]);
  const all = await mc.callerIds(user, { all: true });
  assert.equal(all.length, 3);
  assert.equal(all[0].isPrimary, true); // primary sorts first
  const none = await mc.callerIds(user, { assigned: [] });
  assert.equal(none.length, 0);
});

test('token is cached, and refreshed once on 401', async () => {
  let tokens = 0; let first = true;
  const f = fakeFetch((url) => {
    if (url.endsWith('/token')) { tokens++; return json(200, { access_token: 't' + tokens, expires_in: 3600 }); }
    if (first) { first = false; return json(401, { message: 'expired' }); }
    return json(200, numbersBody);
  });
  const mc = createMightyCall({ getEnv: (k) => ENV[k], fetchFn: f });
  await mc.callerIds(user, { all: true });
  assert.equal(tokens, 2); // initial + refresh after the 401
  await mc.callerIds(user, { all: true });
  assert.equal(tokens, 2); // cached afterwards
});

test('makeCall posts {from,to} in E.164 with both keys', async () => {
  const f = fakeFetch((url) => url.endsWith('/token') ? json(200, { access_token: 't' }) : json(200, { id: 'abc' }));
  const mc = createMightyCall({ getEnv: (k) => ENV[k], fetchFn: f });
  const res = await mc.makeCall(user, '305-555-0000', '(202) 555-0101');
  assert.equal(extractCallId(res), 'abc');
  const call = f.log.at(-1);
  assert.deepEqual(JSON.parse(call.init.body), { from: '+13055550000', to: '+12025550101' });
  assert.equal(call.init.headers['x-api-key'], 'api');
  assert.equal(call.init.headers.authorization, 'Bearer t');
});

test('missing user key names the secret to add', async () => {
  const mc = createMightyCall({ getEnv: (k) => (k === 'MIGHTYCALL_API_KEY' ? 'api' : ''), fetchFn: fakeFetch(() => json(200, {})) });
  await assert.rejects(mc.callerIds(user, { all: true }), /Add the secret MIGHTYCALL_USER_KEY_ARSLAN/);
});

test('API errors surface the provider message', async () => {
  const f = fakeFetch((url) => url.endsWith('/token') ? json(200, { access_token: 't' }) : json(500, { message: 'boom' }));
  const mc = createMightyCall({ getEnv: (k) => ENV[k], fetchFn: f });
  await assert.rejects(mc.callerIds(user, { all: true }), /HTTP 500: boom/);
});

test('pickCallerId prefers the stored number, then primary, then any usable', () => {
  const nums = [{ number: '+1305', canCall: false, isPrimary: true }, { number: '+13055550001', canCall: true }, { number: '+13055550002', canCall: true, isPrimary: false }];
  assert.equal(pickCallerId(nums, '305-555-0002'), '+13055550002');
  assert.equal(pickCallerId(nums, 'unknown'), '', 'must not silently select an arbitrary outbound line');
  assert.equal(pickCallerId([{ number: '+13055550003', canCall: true, isPrimary: true }], 'unknown'), '+13055550003');
  assert.equal(pickCallerId([], ''), '');
});

test('call status polling does not mistake ringing or connected calls for completed calls', () => {
  assert.equal(isCallTerminal({ callStatus: 'Ringing', duration: '0' }), false);
  assert.equal(isCallTerminal({ callStatus: 'Dialing', duration: '' }), false);
  assert.equal(isCallConnected({ callStatus: 'Connected', duration: '0' }), true);
  assert.equal(isCallConnected({ callStatus: null, duration: '0', called: [{ isConnected: true }] }), true);
  assert.equal(isCallTerminal({ callStatus: 'Connected', duration: '23066' }), false);
  assert.equal(isCallConnected({ callStatus: 'Connected', duration: '23066' }), true);
  assert.equal(isCallTerminal({ callStatus: 'Answered', duration: '23066' }), false);
  assert.equal(isCallTerminal({ callStatus: 'Missed', duration: '0' }), true);
  assert.equal(isCallTerminal({ callStatus: 'Canceled', duration: '0' }), true);
  assert.equal(isCallTerminal({ callStatus: 'Completed', duration: '23066' }), true);
});

test('extractCallId finds ids in wrapped responses', () => {
  assert.equal(extractCallId({ data: { call: { guid: ' g1 ' } } }), 'g1');
  assert.equal(extractCallId(null), '');
});

test('callMatchesLead: by id, or by number + time window', () => {
  const lead = { callId: '', lastDialed: '2026-12-19T10:00:00Z', phoneOptions: [{ number: '202-555-0101' }] };
  const call = { direction: 'Outgoing', businessNumber: '+13055550000', called: [{ phone: '+12025550101' }], dateTimeUtc: '2026-12-19T10:03:00Z' };
  assert.equal(callMatchesLead(call, lead, '+13055550000'), true);
  assert.equal(callMatchesLead({ ...call, dateTimeUtc: '2026-12-19T11:00:00Z' }, lead, '+13055550000'), false, 'outside 15 min');
  assert.equal(callMatchesLead(call, lead, '+13055559999'), false, 'other caller id');
  assert.equal(callMatchesLead({ ...call, direction: 'Incoming' }, lead, '+13055550000'), false);
  assert.equal(callMatchesLead({ id: 'x1', direction: 'outgoing' }, { ...lead, callId: 'x1' }, '+1'), true, 'matches by id');
});
