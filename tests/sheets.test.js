import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COLUMNS, ID_HEADER, a1, appendPastedRowsToTab, canonicalHeader, canonicalizeHeaders, colLetter, leadCells, parseSheetRow, phoneColorRuns, runImport, runPush, runs } from '../supabase/functions/_shared/sheets.js';

// ---- in-memory stand-ins for Google Sheets and the database
const colIndex = (L) => [...L].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
function fakeGoogle(tabs) {
  const calls = { writes: 0, appends: 0, formats: [] };
  return {
    tabs: tabs, calls,
    async tabs_() {},
    async read(tab) { return tabs[tab].map((r) => [...r]); },
    async writeCells(data) {
      for (const { range, values } of data) {
        const m = /^'(.*)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(range);
        const [, tab, c1, r1] = m; const sheet = tabs[tab.replace(/''/g, "'")];
        values.forEach((vals, dy) => vals.forEach((v, dx) => {
          const row = (sheet[Number(r1) - 1 + dy] ||= []); row[colIndex(c1) + dx] = v;
        }));
        calls.writes++;
      }
    },
    async append(tab, rows) {
      const startRow = (tabs[tab] || []).length + 1;
      (tabs[tab] ||= []).push(...rows); calls.appends++;
      return rows.length ? `'${tab}'!A${startRow}:A${startRow + rows.length - 1}` : null;
    },
    async formatPhoneColors(tab, cells) { calls.formats.push({ tab, cells }); },
    async addTab(t) { tabs[t] = []; },
  };
}
const asGoogle = (tabs) => { const g = fakeGoogle(tabs); g.tabs = async () => ({ title: 'Auto Dialing', tabs: Object.keys(tabs) }); return g; };

function fakeDb(leads = [], events = []) {
  const db = {
    leads,
    async leadsForTab(tab) { return db.leads.filter((l) => l.sheet_name === tab); },
    async insertLeads(rows) { db.leads.push(...rows); },
    async updateLeadsFromSheet(rows) {
      let updated = 0;
      for (const item of rows) {
        const lead = db.leads.find((l) => l.id === item.id && l.sheet_name === item.sheet_name);
        const dbIsSynced = lead && lead.synced_at && Date.parse(lead.updated_at) <= Date.parse(lead.synced_at);
        if (!dbIsSynced) continue;
        Object.assign(lead, item.fields);
        const stamp = new Date().toISOString();
        lead.updated_at = stamp;
        lead.synced_at = stamp;
        updated++;
      }
      return updated;
    },
    async reconcileSheetRows(tab, ids) {
      const seen = new Set(ids);
      let archived = 0; let revived = 0; let protectedRows = 0;
      for (const lead of db.leads.filter((l) => l.sheet_name === tab)) {
        if (seen.has(lead.id)) {
          if (lead.archived_at) { delete lead.archived_at; revived++; }
          continue;
        }
        const activeStatus = ['call initiated', 'calling', 'in progress'].includes(String(lead.lead_status || '').trim().toLowerCase());
        if (lead.pending_call || activeStatus) { if (!lead.archived_at) protectedRows++; continue; }
        if (!lead.archived_at) { lead.archived_at = new Date().toISOString(); archived++; }
      }
      return {
        archived, revived, protected: protectedRows,
        activeRows: db.leads.filter((l) => l.sheet_name === tab && !l.archived_at).length,
      };
    },
    async dirtyLeads(limit, sheetName = null) { return db.leads.filter((l) => !l.archived_at && (sheetName === null || l.sheet_name === sheetName) && (!l.synced_at || l.updated_at > l.synced_at)).slice(0, limit); },
    async markSynced(ls) { for (const l of ls) db.leads.find((x) => x.id === l.id).synced_at = l.updated_at; },
    async unsyncedEvents() { return events.filter((e) => !e.synced_at); },
    async markEventsSynced(ids) { events.forEach((e) => { if (ids.includes(e.id)) e.synced_at = 'x'; }); },
  };
  return db;
}

const HEADERS = COLUMNS.map((c) => c[0]);
const row = (o) => HEADERS.map((h) => o[h] ?? '');
const workbook = () => ({
  Arslan: [
    [...HEADERS],
    row({ 'Company Name': 'Acme', 'Company Number': '202-555-0101', 'Owner Number': '202-555-0102, 202-555-0103', Industry: 'Media' }),
    row({ 'Company Name': 'Beta', 'Company Number': '202-555-0104', 'Lead Status': 'Voicemail', Attempts: '2', 'Last Dialed': '2026-12-18T09:30:00Z', 'Phone Number Colors': '{"+12025550104":"green"}' }),
    [],
    row({ 'Company Name': 'Gamma', 'Company Number': '202-555-0105' }),
  ],
});

// ---- pure helpers
test('headers: aliases and case/space tolerance', () => {
  assert.equal(canonicalHeader('Phone Number'), 'Company Number');
  assert.equal(canonicalHeader('Owner Number(s)'), 'Owner Number');
  assert.equal(canonicalHeader('Owner Phone Number'), 'Owner Number');
  assert.equal(canonicalHeader('Direct Number'), 'Owner Number');
  assert.equal(canonicalHeader('Direct Phone'), 'Owner Number');
  assert.equal(canonicalHeader('Company Phone Number'), 'Company Number');
  assert.equal(canonicalHeader('Email Address'), 'Email');
  assert.equal(canonicalHeader('  contact   NAME '), 'Name');
  assert.equal(canonicalHeader('lead id'), ID_HEADER);
  assert.equal(canonicalHeader('Job Title'), 'Job Title');
});
test('header aliases recognise common lead-list names and separate repeated phone columns', () => {
  assert.equal(canonicalHeader('Company'), 'Company Name');
  assert.equal(canonicalHeader('Comapny Name'), 'Company Name');
  assert.equal(canonicalHeader('Apollo Number'), 'Owner Number');
  assert.equal(canonicalHeader('Follow Up Date'), 'Next Follow-up');
  assert.equal(canonicalHeader('Linkdin'), 'LinkedIn URL');
  assert.equal(canonicalHeader('Last Dialed'), 'Last Dialed');
  assert.deepEqual(
    canonicalizeHeaders(['Company', 'Phone', 'Phone', 'Owner Number']),
    ['Company Name', 'Company Number', 'Owner Number', 'Owner Number'],
  );
});

test('colLetter / a1 / runs', () => {
  assert.deepEqual([1, 26, 27, 52, 53].map(colLetter), ['A', 'Z', 'AA', 'AZ', 'BA']);
  assert.equal(a1("Ali's Tab", 'A1'), "'Ali''s Tab'!A1");
  assert.deepEqual(runs([5, 0, 1, 2, 7, 8]), [[0, 2], [5, 5], [7, 8]]);
});
test('parseSheetRow maps Direct Number into the dashboard Owner Number field', () => {
  const parsed = parseSheetRow(
    ['Company Name', 'Company Number', 'Direct Number', 'Lead ID'],
    ['Acme Med Spa', '727-555-0101', '727-555-0102, +1 727-555-0103', '123e4567-e89b-42d3-a456-426614174000'],
  );
  assert.equal(parsed.fields.company_number, '727-555-0101');
  assert.equal(parsed.fields.owner_number, '727-555-0102, +1 727-555-0103');
});

test('parseSheetRow combines City and State into the dashboard Location field', () => {
  const parsed = parseSheetRow(
    ['Company', 'City', 'State', 'Phone', 'Lead ID'],
    ['Acme', 'Austin', 'TX', '727-555-0101', '123e4567-e89b-42d3-a456-426614174000'],
  );
  assert.equal(parsed.fields.location, 'Austin, TX');
  assert.equal(parsed.id, '123e4567-e89b-42d3-a456-426614174000');
});

test('parseSheetRow converts types and tolerates junk', () => {
  const headers = [...HEADERS, ID_HEADER];
  const { fields, id } = parseSheetRow(headers, row({ 'Company Name': ' Acme ', Attempts: 'x', 'Last Dialed': 'not a date', 'Phone Number Colors': '[1]' }).concat('abc'));
  assert.equal(fields.company_name, 'Acme'); assert.equal(fields.attempts, 0);
  assert.equal(fields.last_dialed, null); assert.deepEqual(fields.phone_colors, {}); assert.equal(id, 'abc');
});
test('leadCells only touches columns we own', () => {
  const cells = leadCells(['Note', 'My Own Column', 'Lead Status'], { note: 'n', lead_status: 's' });
  assert.deepEqual([...cells].sort((a, b) => a[0] - b[0]), [[0, 'n'], [2, 's']]);
});
test('leadCells splits dashboard Location back into City and State columns on Sheet push', () => {
  const cells = leadCells(['Company', 'City', 'State', 'Phone', 'Lead ID'], {
    company_name: 'Acme', location: 'Austin, TX', company_number: '727-555-0101',
  });
  assert.equal(cells.get(1), 'Austin');
  assert.equal(cells.get(2), 'TX');
});

test('phoneColorRuns colours every matching number separately inside a Sheet cell', () => {
  const runs = phoneColorRuns('202-555-0102, 202-555-0103', {
    '+12025550102': 'green',
    '+12025550103': 'blue',
  });
  assert.deepEqual(runs, [
    { startIndex: 0, format: { foregroundColor: { red: 22 / 255, green: 163 / 255, blue: 74 / 255 } } },
    { startIndex: 12, format: {} },
    { startIndex: 14, format: { foregroundColor: { red: 37 / 255, green: 99 / 255, blue: 235 / 255 } } },
  ]);
  assert.deepEqual(phoneColorRuns('202-555-0102', {}), [], 'clearing a colour removes rich-text runs');
});

// ---- paste import
test('paste append preserves custom columns, maps assigned-tab aliases, and is retry-safe', async () => {
  const tabs = { Arslan: [['Company', 'Phone', 'Owner Number', 'Owner Name', 'Original Source'], ['Existing', '202-555-0199', '', 'Old Owner', 'Keep me']] };
  const google = asGoogle(tabs);
  const lead = {
    id: '123e4567-e89b-42d3-a456-426614174000',
    company_name: 'Acme Studio',
    company_number: '727-555-0101',
    owner_number: '727-555-0102, 727-555-0103',
    contact_name: 'Jordan Lee',
    email: 'jordan@example.com',
    last_dialed: '2026-12-31T10:00:00.000Z',
    custom_fields: { Source: 'Apollo', 'Last Contacted': '2026-12-20' },
  };
  const first = await appendPastedRowsToTab({ google, sheetName: 'Arslan', rows: [lead] });
  assert.equal(first.appended, 1);
  assert.equal(first.skippedExisting, 0);
  assert.equal(tabs.Arslan[0][0], 'Company', 'the existing Company header is kept');
  assert.equal(tabs.Arslan[0][4], 'Original Source', 'team custom columns are kept');
  const header = tabs.Arslan[0];
  const row = tabs.Arslan.find((candidate) => candidate[header.indexOf(ID_HEADER)] === lead.id);
  assert.equal(row[header.indexOf('Company')], 'Acme Studio');
  assert.equal(row[header.indexOf('Phone')], '727-555-0101');
  assert.equal(row[header.indexOf('Owner Number')], '727-555-0102, 727-555-0103');
  assert.equal(row[header.indexOf('Owner Name')], 'Jordan Lee');
  assert.equal(row[header.indexOf('Name')], 'Jordan Lee');
  assert.equal(row[header.indexOf('Source')], 'Apollo');
  assert.equal(row[header.indexOf('Last Contacted')], '2026-12-20');

  const db = fakeDb();
  const imported = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(imported.Arslan.imported, 2, 'the existing row and appended row are both present in the tab');
  const importedLead = db.leads.find((item) => item.company_name === 'Acme Studio');
  assert.ok(importedLead);
  assert.equal(importedLead.company_number, '727-555-0101');
  assert.equal(importedLead.owner_number, '727-555-0102, 727-555-0103');
  assert.equal(importedLead.last_dialed, '2026-12-31T10:00:00.000Z');

  const retry = await appendPastedRowsToTab({ google, sheetName: 'Arslan', rows: [lead] });
  assert.equal(retry.appended, 0);
  assert.equal(retry.skippedExisting, 1);
});

test('paste append and import preserve separate Number 1 / Number 2 / Number 3 owner columns', async () => {
  const tabs = { Saif: [['Company', 'Phone', 'Number 1', 'Number 2', 'Number 3'], ['Existing', '202-555-0100', '', '', '']] };
  const google = asGoogle(tabs);
  const lead = {
    id: '423e4567-e89b-42d3-a456-426614174000',
    company_name: 'Acme',
    company_number: '727-555-0101',
    owner_number: '727-555-0102, 727-555-0103, 727-555-0104',
  };
  await appendPastedRowsToTab({ google, sheetName: 'Saif', rows: [lead] });
  const header = tabs.Saif[0];
  const row = tabs.Saif.find((candidate) => candidate[header.indexOf(ID_HEADER)] === lead.id);
  assert.equal(row[header.indexOf('Number 1')], '727-555-0102');
  assert.equal(row[header.indexOf('Number 2')], '727-555-0103');
  assert.equal(row[header.indexOf('Number 3')], '727-555-0104');

  const db = fakeDb();
  await runImport({ db, google, tabs: ['Saif'] });
  const importedLead = db.leads.find((item) => item.company_name === 'Acme');
  assert.equal(importedLead.owner_number, lead.owner_number);

  const pushed = leadCells(header, { company_name: 'Acme', company_number: '727-555-0101', owner_number: lead.owner_number });
  assert.equal(pushed.get(header.indexOf('Number 1')), '727-555-0102');
  assert.equal(pushed.get(header.indexOf('Number 2')), '727-555-0103');
  assert.equal(pushed.get(header.indexOf('Number 3')), '727-555-0104');
});

test('paste append maps secondary values into existing duplicate header columns', async () => {
  const tabs = { Mahnoor: [['Company', 'Phone', 'Email', 'Email'], ['Existing', '202-555-0100', '', '']] };
  const google = asGoogle(tabs);
  const lead = {
    id: '323e4567-e89b-42d3-a456-426614174000',
    company_name: 'Acme',
    company_number: '727-555-0101',
    email: 'primary@example.com',
    custom_fields: { 'Email (2)': 'secondary@example.com' },
  };
  await appendPastedRowsToTab({ google, sheetName: 'Mahnoor', rows: [lead] });
  const headers = tabs.Mahnoor[0];
  const row = tabs.Mahnoor.find((candidate) => candidate[headers.indexOf(ID_HEADER)] === lead.id);
  const emailColumns = headers.map((header, index) => header === 'Email' ? index : -1).filter((index) => index >= 0);
  assert.equal(emailColumns.length, 2, 'existing duplicate email headers are reused');
  assert.equal(row[emailColumns[0]], 'primary@example.com');
  assert.equal(row[emailColumns[1]], 'secondary@example.com');
  assert.equal(headers.includes('Email (2)'), false, 'no unnecessary extra column is created');
});

test('paste append keeps separate City and State columns while importing a combined Location', async () => {
  const tabs = { Ali: [['Company', 'City', 'State', 'Phone'], ['Existing', 'Orlando', 'FL', '202-555-0199']] };
  const google = asGoogle(tabs);
  const lead = {
    id: '223e4567-e89b-42d3-a456-426614174000',
    company_name: 'Austin Studio',
    location: 'Austin, TX',
    company_number: '727-555-0111',
    custom_fields: { City: 'Austin', State: 'TX' },
  };
  await appendPastedRowsToTab({ google, sheetName: 'Ali', rows: [lead] });
  const header = tabs.Ali[0];
  const row = tabs.Ali.find((candidate) => candidate[header.indexOf(ID_HEADER)] === lead.id);
  assert.equal(row[header.indexOf('City')], 'Austin');
  assert.equal(row[header.indexOf('State')], 'TX');

  const db = fakeDb();
  await runImport({ db, google, tabs: ['Ali'] });
  const importedLead = db.leads.find((item) => item.company_name === 'Austin Studio');
  assert.equal(importedLead.location, 'Austin, TX');
});

test('paste append rejects invalid rows and unknown assigned tabs without modifying a sheet', async () => {
  const tabs = { Arslan: [...workbook().Arslan] };
  const google = asGoogle(tabs);
  await assert.rejects(
    appendPastedRowsToTab({ google, sheetName: 'Arslan', rows: [{ id: 'not-a-uuid', company_name: 'Bad', company_number: '202-555-0199' }] }),
    /valid import batch ID/,
  );
  await assert.rejects(
    appendPastedRowsToTab({ google, sheetName: 'Missing', rows: [{ id: '123e4567-e89b-42d3-a456-426614174000', company_number: '202-555-0199' }] }),
    /not found/,
  );
  assert.equal(google.calls.appends, 0);
});

// ---- import
test('import: new rows get stamped with Lead IDs; blank rows and reruns are ignored', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  const summary = await runImport({ db, google, tabs: ['Arslan'] });
  assert.deepEqual(summary.Arslan, {
    rowsRead: 4, imported: 3, updated: 0, matched: 0,
    archived: 0, revived: 0, protected: 0, activeRows: 3,
  });
  assert.deepEqual(db.leads.map((l) => l.company_name), ['Acme', 'Beta', 'Gamma']);
  assert.equal(db.leads[1].attempts, 2); assert.equal(db.leads[1].lead_status, 'Voicemail');
  assert.deepEqual(db.leads[1].phone_colors, { '+12025550104': 'green' });
  assert.equal(db.leads[1].last_dialed, '2026-12-18T09:30:00.000Z');
  assert.equal(tabs.Arslan[0][HEADERS.length], ID_HEADER);
  assert.deepEqual(tabs.Arslan.slice(1).map((r) => !!r[HEADERS.length]), [true, true, false, true]); // the blank row stays blank
  assert.equal(tabs.Arslan[1][HEADERS.length], db.leads[0].id);
  assert.equal((await db.dirtyLeads(10)).length, 0, 'freshly imported rows are not dirty');
  const again = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(again.Arslan.imported, 0); assert.equal(again.Arslan.updated, 0); assert.equal(db.leads.length, 3);
});

test('import: Direct Number Sheet column refreshes existing leads as Owner Number', async () => {
  const leadId = '123e4567-e89b-42d3-a456-426614174000';
  const directNumbers = '727-555-0102, +1 727-555-0103';
  const tabs = {
    Arslan: [
      ['Company Name', 'Company Number', 'Direct Number', ID_HEADER],
      ['Acme Med Spa', '727-555-0101', directNumbers, leadId],
    ],
  };
  const stamp = new Date().toISOString();
  const db = fakeDb([{
    id: leadId,
    sheet_name: 'Arslan',
    company_name: 'Acme Med Spa',
    company_number: '727-555-0101',
    owner_number: '',
    updated_at: stamp,
    synced_at: stamp,
  }]);
  const result = await runImport({ db, google: asGoogle(tabs), tabs: ['Arslan'] });

  assert.equal(result.Arslan.imported, 0);
  assert.equal(result.Arslan.updated, 1);
  assert.equal(db.leads[0].owner_number, directNumbers);
});

test('import: existing Sheet edits update clean DB rows but never overwrite unsynced app edits', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  const industryCol = HEADERS.indexOf('Industry');
  tabs.Arslan[1][industryCol] = 'Healthcare';
  const sheetUpdate = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(sheetUpdate.Arslan.imported, 0);
  assert.equal(sheetUpdate.Arslan.updated, 1);
  assert.equal(db.leads[0].industry, 'Healthcare');
  assert.equal((await db.dirtyLeads(10)).length, 0, 'Sheet changes are marked synced');

  db.leads[0].industry = 'Dashboard edit';
  db.leads[0].updated_at = '2999-01-01T00:00:00.000Z';
  db.leads[0].synced_at = '2000-01-01T00:00:00.000Z';
  tabs.Arslan[1][industryCol] = 'Stale Sheet edit';
  const protectedUpdate = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(protectedUpdate.Arslan.updated, 0);
  assert.equal(db.leads[0].industry, 'Dashboard edit', 'unsynced dashboard edits take priority');
});

test('import: rows whose ID the database lost are restored with the same ID', async () => {
  const tabs = workbook(); const google = asGoogle(tabs);
  await runImport({ db: fakeDb(), google, tabs: ['Arslan'] });
  const ids = tabs.Arslan.slice(1).map((r) => r[HEADERS.length]).filter(Boolean);
  const fresh = fakeDb();
  await runImport({ db: fresh, google, tabs: ['Arslan'] });
  assert.deepEqual(fresh.leads.map((l) => l.id), ids);
});

test('import: reports a missing tab and unreadable headers instead of throwing', async () => {
  const g = asGoogle({ Odd: [['a', 'b'], ['1', '2']] });
  const s = await runImport({ db: fakeDb(), google: g, tabs: ['Nope', 'Odd'] });
  assert.match(s.Nope.error, /not found/); assert.match(s.Odd.error, /not recognised/);
});

test('import: clearing Lead ID and Lead Status restores the same lead without duplicating it', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  const statusCol = HEADERS.indexOf('Lead Status');
  const betaId = db.leads[1].id;
  tabs.Arslan[2][statusCol] = '';
  tabs.Arslan[2][HEADERS.length] = '';

  const recovered = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(recovered.Arslan.imported, 0);
  assert.equal(recovered.Arslan.updated, 1);
  assert.equal(recovered.Arslan.matched, 1);
  assert.equal(db.leads.length, 3, 'the cleared ID must not create a duplicate');
  assert.equal(tabs.Arslan[2][HEADERS.length], betaId, 'the original Lead ID is written back');
  assert.equal(db.leads[1].lead_status, '', 'a cleared Sheet status moves the lead back to New');

  tabs.Arslan[2][statusCol] = 'Voicemail 2';
  const moved = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(moved.Arslan.updated, 1);
  assert.equal(db.leads[1].lead_status, 'Voicemail 2', 'Voicemail changes flow back from the Sheet');
});

test('import: removing a whole Sheet column preserves its existing database value', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  db.leads[0].industry = 'Keep this database value';
  const industryCol = tabs.Arslan[0].indexOf('Industry');
  for (const row of tabs.Arslan) row.splice(industryCol, 1);
  const result = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(result.Arslan.updated, 0);
  assert.equal(db.leads[0].industry, 'Keep this database value');
});

test('import: deleting a Sheet row archives it but keeps the database record', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  const removedId = db.leads[0].id;
  tabs.Arslan.splice(1, 1);
  const result = await runImport({ db, google, tabs: ['Arslan'] });
  assert.equal(result.Arslan.archived, 1);
  assert.equal(db.leads.length, 3, 'historical row remains stored');
  assert.ok(db.leads.find((l) => l.id === removedId).archived_at);
  assert.equal((await db.dirtyLeads(10)).some((l) => l.id === removedId), false, 'archived rows are never pushed back');
});

// ---- push
test('push: finds rows by Lead ID even after the team re-sorts the sheet, and keeps their own columns', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  const W = HEADERS.length;
  tabs.Arslan[0][W + 1] = 'My Own Column'; tabs.Arslan[1][W + 1] = 'keep me';
  [tabs.Arslan[1], tabs.Arslan[2]] = [tabs.Arslan[2], tabs.Arslan[1]]; // swap Acme and Beta
  const acme = db.leads[0];
  Object.assign(acme, { lead_status: 'Booking', note: 'called back', attempts: 3, updated_at: '2999-01-01T00:00:00.000Z' });
  const out = await runPush({ db, google });
  assert.equal(out.updated, 1); assert.equal(out.appended, 0);
  const sheetRow = tabs.Arslan.find((r) => r[W] === acme.id);
  assert.equal(sheetRow[HEADERS.indexOf('Lead Status')], 'Booking');
  assert.equal(sheetRow[HEADERS.indexOf('Note')], 'called back');
  assert.equal(sheetRow[HEADERS.indexOf('Attempts')], 3);
  assert.equal(sheetRow[W + 1], 'keep me', 'columns the team added are not overwritten');
  assert.equal((await db.dirtyLeads(10)).length, 0, 'marked synced afterwards');
});

test('push: writes individual number colours to Google Sheets rich text', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  const acme = db.leads[0];
  Object.assign(acme, {
    phone_colors: {
      '+12025550101': 'red',
      '+12025550102': 'green',
      '+12025550103': 'blue',
    },
    updated_at: '2999-01-01T00:00:00.000Z',
  });

  const out = await runPush({ db, google });
  assert.equal(out.updated, 1);
  const formatted = google.calls.formats.find((item) => item.tab === 'Arslan');
  assert.ok(formatted, 'phone-number rich text formatting is sent to the Sheet adapter');
  const company = formatted.cells.find((cell) => cell.column === HEADERS.indexOf('Company Number'));
  const owner = formatted.cells.find((cell) => cell.column === HEADERS.indexOf('Owner Number'));
  assert.equal(company.textFormatRuns[0].format.foregroundColor.red, 220 / 255);
  assert.equal(owner.textFormatRuns[0].format.foregroundColor.green, 163 / 255);
  assert.equal(owner.textFormatRuns[2].format.foregroundColor.blue, 235 / 255);
  assert.equal((await db.dirtyLeads(10)).length, 0);
});

test('push: appends leads that are not in the sheet; rejects a tab without Lead IDs', async () => {
  const tabs = workbook(); const google = asGoogle(tabs); const db = fakeDb();
  await runImport({ db, google, tabs: ['Arslan'] });
  db.leads.push({ id: 'new-1', sheet_name: 'Arslan', company_name: 'Delta', company_number: '202-555-0199', attempts: 0, phone_colors: {}, updated_at: '2999', synced_at: null });
  const out = await runPush({ db, google });
  assert.equal(out.appended, 1);
  const last = tabs.Arslan.at(-1);
  assert.equal(last[0], 'Delta'); assert.equal(last[HEADERS.length], 'new-1');

  const bare = asGoogle({ Plain: [[...HEADERS], row({ 'Company Name': 'X' })] });
  const db2 = fakeDb([{ id: 'p1', sheet_name: 'Plain', company_name: 'X', attempts: 0, phone_colors: {}, updated_at: '2999', synced_at: null }]);
  const o2 = await runPush({ db: db2, google: bare });
  assert.match(o2.errors.Plain, /Run Import first/);
  assert.equal(db2.leads[0].synced_at, null, 'nothing was marked synced');
});


test('push: an agent can sync only their own tab and cannot drain global CallEvents', async () => {
  const source = workbook();
  const tabs = {
    Arslan: source.Arslan.map((r) => [...r]),
    'Ali Zain': source.Arslan.map((r) => [...r]),
  };
  const google = asGoogle(tabs);
  const events = [{ id: 99, received_at: 't', event_id: 'e99', call_id: 'global-event', event_type: 'Call', from_number: '+1', to_number: '+2' }];
  const db = fakeDb([], events);
  await runImport({ db, google, tabs: ['Arslan', 'Ali Zain'] });

  const arslan = db.leads.find((l) => l.sheet_name === 'Arslan');
  const ali = db.leads.find((l) => l.sheet_name === 'Ali Zain');
  Object.assign(arslan, { note: 'Arslan-only edit', updated_at: '2999-01-01T00:00:00.000Z' });
  Object.assign(ali, { note: 'Ali-only edit', updated_at: '2999-01-01T00:00:00.000Z' });

  const out = await runPush({ db, google, sheetName: 'Arslan', includeEvents: false });
  assert.equal(out.updated, 1);
  assert.equal(out.callEvents, 0);
  assert.equal(events[0].synced_at, undefined, 'agent push leaves global CallEvents untouched');
  const arslanRow = tabs.Arslan.find((r) => r[HEADERS.length] === arslan.id);
  const aliRow = tabs['Ali Zain'].find((r) => r[HEADERS.length] === ali.id);
  assert.equal(arslanRow[HEADERS.indexOf('Note')], 'Arslan-only edit');
  assert.equal(aliRow[HEADERS.indexOf('Note')], '');
  assert.equal((await db.dirtyLeads(10, 'Ali Zain')).length, 1, 'other agent data stays dirty for its own sync');
});

test('push: call events go to a CallEvents tab', async () => {
  const book = { Arslan: [[...HEADERS, ID_HEADER]] };
  const google = asGoogle(book);
  const events = [{ id: 1, received_at: 't', event_id: 'e', call_id: 'c', event_type: 'Call', from_number: '+1', to_number: '+2' }];
  const out = await runPush({ db: fakeDb([], events), google });
  assert.equal(out.callEvents, 1);
  assert.equal(book.CallEvents[0][0], 'Received At');
  assert.equal(book.CallEvents[1][2], 'c');
});
