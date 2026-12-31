// End-to-end UI test. Runs the REAL index.html + api.js + app.js + supervisor.js in jsdom, with the Supabase
// transport pointed at the REAL migration on a local Postgres (role switching + JWT claims, like PostgREST).
// Faked: the HTTP hop, Supabase Auth, the Chrome extension, and the edge function's MightyCall calls.
// Needs PGHOST/PGPORT/PGUSER (a local Postgres) and psql; skipped otherwise.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { JSDOM } from 'jsdom';
import pg from 'pg';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(ROOT + p, 'utf8');
const skip = !process.env.PGHOST;
const DB = `dialer_ui_${process.pid}`;
const ID = { saif: '00000000-0000-0000-0000-0000000000a1', muq: '00000000-0000-0000-0000-0000000000a2', arslan: '00000000-0000-0000-0000-0000000000b1' };
const INVENTORY = [
  { number: '+13055550000', label: 'Main', isPrimary: true, isEnabled: true, canCall: true },
  { number: '+13055550001', label: 'Sales', isPrimary: false, isEnabled: true, canCall: true },
  { number: '+13055550002', label: 'Support', isPrimary: false, isEnabled: true, canCall: true },
];

let admin, db, dom, w;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error('Timed out waiting for: ' + what);
    await sleep(15);
  }
}
const $ = (id) => w.document.getElementById(id);
const sql = (q, p) => db.query(q, p).then((r) => r.rows);

test('call completion is manual-only and never polls MightyCall history', () => {
  const app = read('web/js/app.js');
  const api = read('web/js/api.js');
  const edge = read('supabase/functions/api/index.ts');
  assert.doesNotMatch(app, /startPolling|stopPolling|smartDialerPollCallHistory|pollTimer/);
  assert.doesNotMatch(api, /smartDialerPollCallHistory|pollCallHistory/);
  assert.doesNotMatch(edge, /async pollCallHistory/);
  assert.match(app, /extensionCall\("ANSWER_COORDS"\)/);
  assert.match(app, /extensionCall\("HANGUP_COORDS"\)/);
  assert.match(app, /hang\.disabled = !state\.callStarted \|\| state\.busy;/);
  assert.match(app, /await markCallEnded\(\)/);
});

test('manual Hang Up reconciles a far-end hangup only when MightyCall confirms idle', () => {
  const extension = read('extension/service-worker.js');
  assert.match(extension, /which === "hangup" && tabs === 1/);
  assert.match(extension, /getWebPhoneStatus\(mcTab\.id\)/);
  assert.match(extension, /\["ready", "registered"\]\.includes\(phone\.phoneStatus\)/);
  assert.match(extension, /code: "ALREADY_ENDED"/);
  assert.match(extension, /BUTTON_NOT_SHOWING/);
});

test('manual notes can generate and save a CRM description without requiring an outcome', () => {
  const app = read('web/js/app.js');
  const edge = read('supabase/functions/api/index.ts');
  assert.match(app, /function getDescriptionSource\(\)/);
  assert.match(app, /getDescriptionSource\(\)\.length >= 20/);
  assert.match(app, /generate\.hidden = !hasLead \|\| state\.aiSummaryPendingSave/);
  assert.match(app, /generate\.disabled = state\.callStarted \|\| !hasDescriptionSource \|\| state\.busy/);
  assert.match(app, /await flushPendingNotes\(\)/);
  assert.match(app, /smartDialerGenerateCallDescription", source, state\.descriptionOutcome/);
  assert.match(app, /if \(!state\.descriptionOutcome\) \{[\s\S]*?smartDialerSaveNotes/);
  assert.match(app, /Description saved to this lead's Notes cell/);
  assert.match(edge, /manual notes or transcript/);
});

test('Call Finished completes the dashboard call state without sending a MightyCall hangup command', () => {
  const app = read('web/js/app.js');
  const css = read('web/css/app.css');
  assert.match(app, /id="callFinishedBtn"/);
  assert.match(app, /finished\.disabled = !state\.callStarted \|\| state\.busy/);
  assert.ok(app.includes('$("callFinishedBtn").addEventListener("click", finishCallFromLead);'));
  const finish = app.match(/async function finishCallFromLead\(\) \{([\s\S]*?)\n\}/);
  assert.ok(finish, 'Call Finished handler exists');
  assert.match(finish[1], /serverCall\("smartDialerEndCall", state\.lead\.rowNumber\)/);
  assert.match(finish[1], /markCallEnded\(/);
  assert.doesNotMatch(finish[1], /extensionCall/);
  assert.match(css, /\.actions \{[^}]*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
});

test('Manual Notes + Lead Status can save to Sheets without generating a description or advancing', () => {
  const html = read('web/index.html');
  const app = read('web/js/app.js');
  const api = read('web/js/api.js');
  const migration = read('supabase/migrations/20261231120500_manual_notes_save_outcome.sql');
  assert.match(html, /id="descriptionOutcomeSelect"[^>]*aria-label="Lead Status"/);
  assert.ok(html.includes('id="saveManualOutcomeBtn"') && html.includes('Save to Sheets'));
  assert.ok(html.includes('id="generateDescriptionBtn"') && html.includes('Generate description'));
  assert.match(app, /outcomeSelect\.hidden = !hasLead/);
  assert.match(app, /manualOutcomeSave\.hidden = !hasLead \|\| !state\.descriptionOutcome \|\| state\.aiSummaryPendingSave/);
  assert.match(app, /generate\.hidden = !hasLead \|\| state\.aiSummaryPendingSave/);
  const saveStart = app.indexOf('async function saveManualNotesAndOutcome() {');
  const saveEnd = app.indexOf('\n}\n// Transcription events', saveStart);
  assert.ok(saveStart >= 0 && saveEnd > saveStart, 'manual save handler exists');
  const save = app.slice(saveStart, saveEnd);
  assert.match(save, /smartDialerSaveManualNotesAndOutcome/);
  assert.match(save, /pushSavedChangesToSheet\(oldLead\.rowNumber\)/);
  assert.doesNotMatch(save, /smartDialerGenerateCallDescription|smartDialerSaveDescriptionAndOutcome|renderLead\(/);
  assert.match(app, /\$\("saveManualOutcomeBtn"\)\.addEventListener\("click", saveManualNotesAndOutcome\)/);
  assert.match(api, /smartDialerSaveManualNotesAndOutcome: \['dialer_save_manual_notes_and_outcome'/);
  assert.match(migration, /descriptionGenerated', false/);
  assert.match(migration, /advanced', false/);
  assert.match(migration, /grant execute on function public\.dialer_save_manual_notes_and_outcome/);
});

test('Import Leads page pastes, previews, and imports into the authenticated agent tab', () => {
  const html = read('web/index.html');
  const app = read('web/js/app.js');
  const api = read('web/js/api.js');
  const edge = read('supabase/functions/api/index.ts');
  const sheets = read('supabase/functions/_shared/sheets.js');
  assert.match(html, /data-view="import-leads"/);
  assert.match(html, /id="pasteLeadsBox"/);
  assert.match(html, /id="sortPasteLeadsBtn"/);
  assert.match(html, /id="pastePreviewSamples"/);
  assert.match(html, /id="confirmPasteLeadsBtn"/);
  assert.match(app, /window\.ElvinLeadImport\.parsePastedLeads/);
  assert.match(app, /smartDialerAppendPastedLeads/);
  assert.match(api, /smartDialerAppendPastedLeads: 'appendPastedLeads'/);
  assert.match(edge, /async appendPastedLeads\(c, \[payload\]\)/);
  assert.match(edge, /appendPastedRowsToTab\(\{ google, sheetName: c\.user\.sheet_name, rows \}\)/);
  assert.match(sheets, /export async function appendPastedRowsToTab/);
  assert.match(sheets, /google\.append\(sheetName, output\)/);
});

test('Mac training shortcuts reach MightyCall and confirm saved buttons', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  const worker = read('extension/service-worker.js');
  const content = read('extension/mightycall-content.js');

  assert.equal(manifest.version, '2.4.4');
  assert.equal(manifest.commands['teach-answer'].suggested_key.mac, 'Alt+Shift+A');
  assert.equal(manifest.commands['teach-hangup'].suggested_key.mac, 'Alt+Shift+H');
  assert.match(worker, /chrome\.commands\.onCommand\.addListener/);
  assert.match(worker, /ELVIN_BEGIN_TEACH/);
  assert.match(content, /window\.__elvinTeachMessageListener/);
  assert.match(content, /chrome\.runtime\.onMessage\.addListener/);
  assert.match(content, /ELVIN_BEGIN_TEACH/);
  assert.match(content, /ELVIN_TEACH_SAVED/);
});

// ---- fake transport ---------------------------------------------------------------------------
async function runRpc(session, name, params = {}) {
  const c = await db.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${session ? 'authenticated' : 'anon'}`);
    if (session) await c.query('select set_config($1, $2, true)', ['request.jwt.claims', JSON.stringify({ sub: session.user.id })]);
    const keys = Object.keys(params);
    const { rows } = await c.query(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map((k) => params[k]));
    await c.query('commit');
    return { data: rows[0].r, error: null };
  } catch (e) {
    await c.query('rollback').catch(() => {});
    return { data: null, error: { message: e.message } };
  } finally { c.release(); }
}

function installFakes() {
  let session = null; const listeners = [];
  const users = { 'arslan@elvindialer.com': ID.arslan, 'muq@elvindialer.com': ID.muq };
  w.supabase = { createClient: () => ({
    auth: {
      async signInWithPassword({ email, password }) {
        if (!users[email] || password !== 'pw') return { error: { message: 'Invalid login credentials' } };
        session = { access_token: 'tok', user: { id: users[email] } };
        return { data: { session }, error: null };
      },
      async getSession() { return { data: { session } }; },
      async signOut() { session = null; listeners.forEach((f) => f('SIGNED_OUT')); return { error: null }; },
      async refreshSession() { return { error: new Error('no refresh in tests') }; },
      onAuthStateChange(f) { listeners.push(f); return {}; },
    },
    rpc: (name, params) => runRpc(session, name, params),
  }) };

  // The edge function: caller-ID filtering + call placement are emulated; DB steps use the real RPCs.
  const callDestinations = [];
  w.__testCallDestinations = callDestinations;
  w.fetch = async (_url, init) => {
    const { action, args } = JSON.parse(init.body);
    const done = (data) => ({ ok: true, status: 200, json: async () => ({ ok: true, data }) });
    const fail = (error) => ({ ok: false, status: 400, json: async () => ({ ok: false, error }) });
    const [me] = await sql('select * from public.profiles where id = $1', [session.user.id]);
    if (action === 'getCallerIds') {
      const assigned = (await sql('select phone from public.caller_assignments where user_id = $1', [me.id])).map((r) => r.phone);
      const numbers = me.all_numbers ? INVENTORY : INVENTORY.filter((n) => assigned.includes(n.number));
      return done({ success: true, numbers, selectedNumber: me.selected_caller_id || '', selectableCount: numbers.length, message: numbers.length ? '' : 'No caller IDs have been assigned.' });
    }
    if (action === 'setCallerId') {
      const r = await runRpc(session, 'dialer_set_selected_caller', { p_phone: args[0] });
      return r.error ? fail(r.error.message) : done({ success: true, selectedNumber: r.data });
    }
    if (action === 'startCall') {
      const [row, from, dest, mode] = args;
      callDestinations.push(dest);
      const claim = await runRpc(session, 'dialer_claim_call', { p_seq: row, p_destination: dest, p_mode: mode });
      if (claim.error) return fail(claim.error.message);
      const mark = await runRpc(session, 'dialer_mark_call_started', { p_seq: row, p_from: from, p_call_id: 'call-ui' });
      return mark.error ? fail(mark.error.message) : done({ success: true, message: 'MightyCall accepted the outbound call request.' });
    }
    if (action === 'endCall') {
      const ended = await runRpc(session, 'dialer_end_call', { p_seq: args[0] });
      return ended.error ? fail(ended.error.message) : done({ success: true, lead: ended.data, callEnded: true, message: 'Call ended.' });
    }
    if (action === 'pollCallHistory') return done({ success: true, callEnded: false });
    if (action === 'pushMyChanges') return done({ success: true, summary: { updated: 1, appended: 0, callEvents: 0, errors: {} } });
    if (action === 'importMyLeads') { // the real import is unit-tested in sheets.test.js; here it just adds a lead to the agent's own tab
      await sql("insert into public.leads (sheet_name, company_name, company_number) values ($1, 'Delta Electric', '202-555-0107')", [me.sheet_name]);
      return done({ success: true, imported: 1, rowsRead: 4 });
    }
    if (action === 'adminNumbers') return me.role === 'agent' ? fail('Supervisor access is required for this action.') : done({ success: true, numbers: INVENTORY });
    if (action === 'adminSync') return done({ success: true, summary: {} });
    if (action === 'adminDiagnostics') return done({ success: true, database: { ok: true }, mightycall: { ok: true, detail: '3 business numbers' }, deepgram: { ok: true }, groq: { ok: false, detail: 'GROQ_API_KEY missing' }, sheets: { ok: true } });
    return fail('Unhandled fake action ' + action);
  };

  // Fake Chrome extension bridge: answers the page's postMessage requests (jsdom omits event.source).
  w.postMessage = (msg) => {
    if (!msg || msg.channel !== 'ELVIN_SMART_DIALER_PAGE') return;
    const response = { ok: true, bridgeReached: true, paired: true, mightyCallTabFound: true, extensionVersion: '2.4.2', webPhoneReady: true, webPhone: { available: true, phoneStatus: 'registered', userStatus: 'available' } };
    setTimeout(() => w.dispatchEvent(new w.MessageEvent('message', { data: { channel: 'ELVIN_SMART_DIALER_EXTENSION', requestId: msg.requestId, response }, source: w })), 0);
  };
}

async function boot() {
  const html = read('web/index.html').replace(/<script src="[^"]+"><\/script>/g, '');
  dom = new JSDOM(html, { url: 'https://dialer.test/', pretendToBeVisual: true, runScripts: 'outside-only' });
  w = dom.window;
  w.scrollTo = () => {};
  w.CSS = { escape: (s) => s };
  w.ELVIN_CONFIG = { supabaseUrl: 'https://x.supabase.co', supabaseAnonKey: 'anon', emailDomain: 'elvindialer.com' };
  installFakes();
  for (const file of ['web/js/theme.js', 'web/js/api.js', 'web/js/app.js', 'web/js/supervisor.js']) w.eval(read(file));
}

before(async () => {
  if (skip) return;
  admin = new pg.Client({ database: 'postgres' }); await admin.connect();
  await admin.query(`drop database if exists ${DB} with (force)`); await admin.query(`create database ${DB}`);
  const psql = (f) => execFileSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-f', f], { stdio: ['ignore', 'ignore', 'inherit'] });
  psql(ROOT + 'tests/sql/00_supabase_stub.sql'); psql(ROOT + 'supabase/migrations/20261219000000_init.sql');
  psql(ROOT + 'supabase/migrations/20261221202203_allow_same_lead_calls_and_import_sheet_edits.sql');
  psql(ROOT + 'supabase/migrations/20261222144900_require_explicit_dial_destination.sql');
  db = new pg.Pool({ database: DB });
  db.on('error', () => {}); // an idle connection dropped during teardown is not a test failure
  await sql(`insert into auth.users (id, email) values ('${ID.saif}', 's@x'), ('${ID.muq}', 'm@x'), ('${ID.arslan}', 'a@x')`);
  await sql(`insert into public.profiles (id, username, full_name, role, role_label, sheet_name, all_numbers) values
    ('${ID.saif}', 'saif', 'Saif', 'admin', 'CEO / Admin', 'Sheet1', true),
    ('${ID.muq}', 'muq', 'Muq Adam', 'supervisor', 'Manager / Supervisor', 'Sheet1', true),
    ('${ID.arslan}', 'arslan', 'Arslan Ashraf', 'agent', 'Dialing Agent', 'Arslan', false)`);
  await sql(`insert into public.caller_assignments (user_id, phone) values ('${ID.arslan}', '+13055550000'), ('${ID.arslan}', '+13055550001')`);
  await sql(`insert into public.leads (sheet_name, company_name, company_number, owner_number, contact_name) values
    ('Arslan', 'Acme Plumbing', '202-555-0101', '202-555-0106', 'Pat Lee'),
    ('Arslan', 'Beta Roofing', '', '202-555-0102, 202-555-0103', ''),
    ('Arslan', 'Gamma Dental', '202-555-0104', '', '')`);
  await boot();
});
after(async () => {
  if (skip) return;
  w && w.close();           // stops the page's timers
  await sleep(150);          // let in-flight queries from the page finish before the pool closes
  await db.end();
  await admin.query(`drop database if exists ${DB} with (force)`); await admin.end();
});

const opts = { skip: skip && 'needs a local Postgres (PGHOST/PGPORT/PGUSER)' };
const login = async (user, pw = 'pw') => {
  await waitFor(() => !$('loginScreen').hidden && $('loginUser').options.length, 'login screen with profiles');
  $('loginUser').value = user; $('loginPassword').value = pw; $('loginBtn').click();
};

test('login: profile picker is loaded from the database and a wrong password is rejected', opts, async () => {
  await login('arslan', 'wrong');
  await waitFor(() => $('loginError').textContent.includes('incorrect'), 'error message');
  assert.deepEqual([...$('loginUser').options].map((o) => o.value).sort(), ['arslan', 'muq', 'saif']);
  assert.equal($('app').style.display, 'none');
});

test('agent: signs in, sees their queue and only their assigned caller IDs, no Supervisor tab', opts, async () => {
  await login('arslan');
  await waitFor(() => $('app').style.display === 'flex' && $('leadContent').textContent.includes('Acme Plumbing'), 'dashboard with first lead');
  assert.equal($('activeUserName').textContent, 'Arslan Ashraf');
  assert.equal($('activeUserRole').textContent, 'Dialing Agent');
  assert.deepEqual(['total', 'dialed', 'remaining'].map((id) => $(id).textContent), ['3', '0', '3']);
  assert.equal($('tabSupervisor').hidden, true);
  assert.equal($('menuSupervisorItem').hidden, true);
  await waitFor(() => $('callerIdSelect') && $('callerIdSelect').options.length === 2, 'two assigned caller IDs');
  assert.deepEqual([...$('callerIdSelect').options].map((o) => o.value), ['+13055550000', '+13055550001']);
  assert.match($('queueList').textContent, /Beta Roofing/);
  await waitFor(() => /WebPhone ready/.test($('extensionPill').textContent), 'extension pill ready');
  await assert.rejects(w.ElvinApi.call('adminOverview'), /Supervisor access/);
});

test('agent: dial, pick Voicemail, Save & Next, then Undo restores the lead', opts, async () => {
  await waitFor(() => !$('dialBtn').disabled, 'Dial enabled');
  $('dialBtn').click();
  await waitFor(() => /Waiting for agent connection/.test($('callPill').textContent), 'call request accepted without assuming connection');
  const [started] = await sql("select lead_status, attempts, call_id from public.leads where company_name = 'Acme Plumbing'");
  assert.deepEqual(started, { lead_status: 'Call Initiated', attempts: 1, call_id: 'call-ui' });
  assert.equal(((await sql('select selected_caller_id from public.profiles where id = $1', [ID.arslan]))[0]).selected_caller_id, '+13055550000');

  await waitFor(() => !$('hangBtn').disabled, 'Hang Up enabled');
  $('hangBtn').click();
  await waitFor(() => /Call ended/.test($('callPill').textContent), 'first call ended');
  $('leadEmailInput').value = 'pat@acme.test'; $('leadEmailInput').dispatchEvent(new w.Event('input'));
  $('voicemailBtn').click();
  await waitFor(() => !$('saveAndNextBtn').hidden && !$('saveAndNextBtn').disabled, 'Save & Next available');
  assert.match($('saveAndNextBtn').textContent, /Save & Next · Voicemail/);
  const phoneChoices = [...$('leadContent').querySelectorAll('[data-lead-phone]')];
  assert.equal(phoneChoices.length, 2);
  assert.equal(phoneChoices[1].disabled, false, 'another phone remains selectable after an outcome is chosen');
  phoneChoices[1].click();
  await waitFor(() => !$('dialBtn').disabled && $('saveAndNextBtn').hidden, 'choosing another number cancels the pending outcome and re-enables Dial');
  assert.match($('callRouteStatus').textContent, /\+12025550106/);
  $('dialBtn').click();
  await waitFor(() => w.__testCallDestinations.length === 2, 'second number dial request');
  assert.equal(w.__testCallDestinations[1], '202-555-0106');
  await waitFor(() => !$('hangBtn').disabled, 'second Hang Up enabled');
  $('hangBtn').click();
  await waitFor(() => /Call ended/.test($('callPill').textContent), 'second call ended');
  $('voicemailBtn').click();
  await waitFor(() => !$('saveAndNextBtn').hidden && !$('saveAndNextBtn').disabled, 'second outcome ready');
  $('saveAndNextBtn').click();
  await waitFor(() => $('leadContent').textContent.includes('Beta Roofing'), 'next lead shown');
  const [saved] = await sql("select lead_status, email, last_call_result from public.leads where company_name = 'Acme Plumbing'");
  assert.deepEqual(saved, { lead_status: 'Voicemail', email: 'pat@acme.test', last_call_result: 'Voicemail' });
  assert.deepEqual(['total', 'remaining'].map((id) => $(id).textContent), ['2', '2']);

  await waitFor(() => !$('undoActionBtn').disabled, 'Undo enabled');
  $('undoActionBtn').click();
  await waitFor(() => $('leadContent').textContent.includes('Acme Plumbing'), 'undone lead is back');
  const [undone] = await sql("select lead_status, email from public.leads where company_name = 'Acme Plumbing'");
  assert.deepEqual(undone, { lead_status: '', email: '' });
});

test('agent: Next skips without changing anything; Voicemail queue is separate and empty', opts, async () => {
  await waitFor(() => !$('nextBtn').disabled, 'Next enabled');
  $('leadEmailInput').value = 'sales/lead';
  $('leadEmailInput').dispatchEvent(new w.Event('input'));
  $('nextBtn').click();
  await waitFor(() => $('leadContent').textContent.includes('Beta Roofing'), 'Next ignores email punctuation and skips to the next lead');
  const ownerLines = [...$('leadContent').querySelectorAll('[data-lead-phone]')];
  assert.deepEqual(ownerLines.map(button => button.dataset.leadPhone), ['202-555-0102', '202-555-0103']);
  assert.match(ownerLines[0].textContent, /Line 1 · Owner Number 1/);
  assert.match(ownerLines[1].textContent, /Line 2 · Owner Number 2/);
  assert.deepEqual((await sql("select lead_status, attempts, email from public.leads where company_name = 'Acme Plumbing'"))[0], { lead_status: '', attempts: 2, email: 'sales/lead' });
  assert.match($('leadContent').textContent, /202-555-0102/); // owner-only lead offers its owner numbers

  await waitFor(() => !$('voicemailDialingModeBtn').disabled, 'queue switch enabled');
  $('voicemailDialingModeBtn').click();
  await waitFor(() => $('voicemailDialingModeBtn').classList.contains('active') && /No eligible leads/.test($('leadContent').textContent), 'voicemail queue is empty');
  $('newDialingModeBtn').click();
  await waitFor(() => $('newDialingModeBtn').classList.contains('active') && $('leadContent').textContent.includes('Acme Plumbing'), 'back to the new queue');
});

test('agent: Import new leads adds them to the queue without replacing the lead on screen', opts, async () => {
  const shown = () => $('leadContent').querySelector('.lead-name').textContent;
  const before = shown();
  assert.equal($('total').textContent, '3');
  $('importLeadsBtn').click();
  await waitFor(() => $('total').textContent === '4', 'queue count grows after the import');
  assert.equal(shown(), before, 'the current lead is untouched');
  assert.match($('toast').textContent, /1 new lead imported/);
  assert.equal($('importLeadsBtn').disabled, false, 'button is usable again');
  await waitFor(() => /Delta Electric/.test($('queueList').textContent) || $('remaining').textContent !== '0', 'preview refreshed');
});

test('logout returns to sign-in', opts, async () => {
  $('logoutBtn').click();
  await waitFor(() => !$('loginScreen').hidden && /signed out/.test($('loginError').textContent), 'login screen');
});

test('supervisor: Supervisor tab loads the team, saves caller-ID assignments, runs the system check', opts, async () => {
  await login('muq');
  await waitFor(() => $('app').style.display === 'flex', 'dashboard');
  assert.equal($('tabSupervisor').hidden, false);
  $('tabSupervisor').click();
  await waitFor(() => w.document.querySelectorAll('[data-card]').length === 3, 'agent cards rendered');
  assert.equal($('view-supervisor').hidden, false); assert.equal($('view-dialer').hidden, true);
  await waitFor(() => $('supNumbers').textContent.includes('+1 305 555 0002'), 'number inventory');

  const card = w.document.querySelector(`[data-card="${ID.arslan}"]`);
  assert.equal(card.querySelector('[data-save]').disabled, true, 'nothing to save yet');
  assert.equal(card.querySelectorAll('[aria-pressed="true"]').length, 2);
  card.querySelector('[data-phone="+13055550002"]').click();
  const after = w.document.querySelector(`[data-card="${ID.arslan}"]`);
  assert.match(after.textContent, /unsaved changes/);
  assert.equal(after.querySelector('[data-save]').disabled, false);
  after.querySelector('[data-phone="+13055550000"]').click(); // un-assign the main line
  w.document.querySelector(`[data-card="${ID.arslan}"] [data-save]`).click();
  const assigned = async () => (await sql('select phone from public.caller_assignments where user_id = $1 order by phone', [ID.arslan])).map((r) => r.phone);
  await waitFor(async () => (await assigned()).join() === '+13055550001,+13055550002', 'saved assignment reaches the database');
  await waitFor(() => !/unsaved changes/.test(w.document.querySelector(`[data-card="${ID.arslan}"]`).textContent), 'saved state shown');

  $('supHealthBtn').click();
  await waitFor(() => $('supHealth').textContent.includes('GROQ_API_KEY missing'), 'health check rendered');
});

test('a supervisor cannot edit an admin account', opts, async () => {
  const saif = w.document.querySelector(`[data-card="${ID.saif}"]`);
  assert.ok(saif);
  assert.equal(saif.querySelector('[data-all]').disabled, true);
  const adminLocked = [...saif.querySelectorAll('[data-phone]')].every((b) => b.disabled);
  assert.equal(adminLocked, true);
  assert.match(saif.textContent, /Only an admin can change this account/);
});
