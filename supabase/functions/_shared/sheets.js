// Google Sheets <-> Supabase sync.
//   import: new Sheet rows -> Supabase; edits to existing rows are accepted only when the DB copy is already synced.
//           Unsynced dashboard edits win and are pushed back to the Sheet. Missing DB rows with IDs are restored.
//   push:   leads changed in Supabase -> their Sheet row (found by Lead ID, so sorting/inserting rows is safe).
// Supabase is the source of truth; edits made to EXISTING rows in the Sheet are overwritten by the next push.
// Plain ES module: Deno (edge) + Node (tests).

const enc = new TextEncoder();

// [Sheet header, leads column, kind]
export const COLUMNS = [
  ['Company Name', 'company_name'], ['Industry', 'industry'], ['Location', 'location'], ['Website', 'website'],
  ['LinkedIn URL', 'linkedin_url'], ['Company Number', 'company_number'], ['Owner Number', 'owner_number'],
  ['Name', 'contact_name'], ['Email', 'email'], ['Lead Status', 'lead_status'], ['Person On call', 'person_on_call'],
  ['Description', 'description'], ['Note', 'note'], ['Attempts', 'attempts', 'int'], ['Last Dialed', 'last_dialed', 'ts'],
  ['Last Call Result', 'last_call_result'], ['Call Duration', 'call_duration'], ['Next Follow-up', 'next_follow_up'],
  ['Do Not Call', 'do_not_call'], ['MightyCall Call ID', 'call_id'], ['Phone Number Colors', 'phone_colors', 'json'],
];
export const ID_HEADER = 'Lead ID';
export const EVENTS_TAB = 'CallEvents';
const EVENT_HEADERS = ['Received At', 'Event ID', 'Call ID', 'Event Timestamp', 'Event Type', 'From', 'To', 'Extension',
  'Call Duration', 'System Disposition', 'Agent Disposition'];

const ALIASES = {
  'phone number': 'Company Number', phone: 'Company Number', 'contact name': 'Name', status: 'Lead Status',
  notes: 'Note', city: 'Location', 'web site': 'Website', linkedin: 'LinkedIn URL', 'person on call': 'Person On call',
};
const norm = (h) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const BY_NORM = new Map([...COLUMNS.map((c) => c[0]), ID_HEADER].map((h) => [norm(h), h]));

export const canonicalHeader = (h) => ALIASES[norm(h)] || BY_NORM.get(norm(h)) || String(h ?? '').trim();
export const colLetter = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
export const a1 = (tab, range) => `'${String(tab).replace(/'/g, "''")}'!${range}`;
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

function parseCell(kind, raw) {
  const v = String(raw ?? '').trim();
  if (kind === 'int') return Number.parseInt(v, 10) || 0;
  if (kind === 'ts') { const t = Date.parse(v); return v && Number.isFinite(t) ? new Date(t).toISOString() : null; }
  if (kind === 'json') { try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } }
  return v;
}

/** One Sheet row -> leads columns (+ the Lead ID cell). Unknown columns are ignored. */
export function parseSheetRow(headers, row) {
  const fields = {};
  for (const [header, column, kind] of COLUMNS) {
    const i = headers.indexOf(header);
    fields[column] = parseCell(kind, i >= 0 ? row[i] : '');
  }
  const idAt = headers.indexOf(ID_HEADER);
  return { fields, id: idAt >= 0 ? String(row[idAt] ?? '').trim() : '' };
}

function cellValue(kind, v) {
  if (kind === 'int') return Number(v) || 0;
  if (kind === 'ts') return v ? new Date(v).toISOString() : '';
  if (kind === 'json') return v && Object.keys(v).length ? JSON.stringify(v) : '';
  return v ?? '';
}


// Compare values in the Sheet's display format with the corresponding database fields.
function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableJson(value[key])]));
  }
  return value;
}
function sameSheetValue(kind, sheetValue, dbValue) {
  if (kind === 'int') return (Number.parseInt(sheetValue, 10) || 0) === (Number(dbValue) || 0);
  if (kind === 'ts') {
    const stamp = (value) => {
      if (!value) return '';
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? String(parsed) : String(value);
    };
    return stamp(sheetValue) === stamp(dbValue);
  }
  if (kind === 'json') return JSON.stringify(stableJson(sheetValue || {})) === JSON.stringify(stableJson(dbValue || {}));
  return String(sheetValue ?? '').trim() === String(dbValue ?? '').trim();
}
function sameSheetFields(fields, lead) {
  return COLUMNS.every(([, column, kind]) => sameSheetValue(kind, fields[column], lead[column]));
}
/** Cells we own on one lead: Map(column index -> value). Columns the team added themselves are never touched. */
export function leadCells(headers, lead) {
  const cells = new Map();
  for (const [header, column, kind] of COLUMNS) {
    const i = headers.indexOf(header);
    if (i >= 0) cells.set(i, cellValue(kind, lead[column]));
  }
  return cells;
}

/** Group sorted indexes into [start, end] runs so each row needs as few ranges as possible. */
export function runs(indexes) {
  const out = [];
  for (const i of [...indexes].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && i === last[1] + 1) last[1] = i; else out.push([i, i]);
  }
  return out;
}

// ---------------------------------------------------------------- Google API

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function signJwt(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[A-Z ]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

export function createGoogleSheets({ getEnv, fetchFn = fetch }) {
  let cached = null;
  const sheetId = () => {
    const id = getEnv('GOOGLE_SHEET_ID');
    if (!id) throw new Error('GOOGLE_SHEET_ID is not set in the edge function secrets.');
    return id;
  };
  async function accessToken() {
    if (cached && cached.exp > Date.now()) return cached.token;
    const raw = getEnv('GOOGLE_SERVICE_ACCOUNT_JSON');
    if (!raw) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set in the edge function secrets.');
    let sa; try { sa = JSON.parse(raw); } catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.'); }
    const res = await fetchFn(sa.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signJwt(sa) }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.access_token) throw new Error(`Google sign-in failed: ${out.error_description || out.error || res.status}`);
    cached = { token: out.access_token, exp: Date.now() + (Number(out.expires_in) || 3600) * 1000 - 60000 };
    return cached.token;
  }
  async function api(path, init = {}) {
    const res = await fetchFn(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId()}${path}`, {
      ...init, headers: { ...(init.headers || {}), authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Google Sheets API ${res.status}: ${out.error?.message || 'request failed'}`);
    return out;
  }
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
  return {
    async tabs() {
      const m = await api('?fields=properties.title,sheets.properties.title');
      return { title: m.properties?.title || '', tabs: (m.sheets || []).map((s) => s.properties.title) };
    },
    async read(tab) {
      const r = await api(`/values/${encodeURIComponent(a1(tab, 'A1:ZZ'))}?valueRenderOption=FORMATTED_VALUE`);
      return r.values || [];
    },
    async writeCells(data) {
      for (let i = 0; i < data.length; i += 300) await post('/values:batchUpdate', { valueInputOption: 'RAW', data: data.slice(i, i + 300) });
    },
    async append(tab, rows) {
      if (rows.length) await post(`/values/${encodeURIComponent(a1(tab, 'A1'))}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: rows });
    },
    addTab: (title) => post(':batchUpdate', { requests: [{ addSheet: { properties: { title } } }] }),
  };
}

// ---------------------------------------------------------------- sync runs
// db = { leadsForTab(tab), insertLeads(rows), updateLeadsFromSheet(rows), dirtyLeads(limit), markSynced(leads), unsyncedEvents(limit), markEventsSynced(ids) }

export async function runImport({ db, google, tabs }) {
  const summary = {};
  const existing = new Set((await google.tabs()).tabs);
  for (const tab of tabs) {
    if (!existing.has(tab)) { summary[tab] = { error: 'Tab not found in the spreadsheet.' }; continue; }
    const values = await google.read(tab);
    const headers = (values[0] || []).map(canonicalHeader);
    if (!headers.includes('Company Number') && !headers.includes('Company Name')) {
      summary[tab] = { error: 'Header row not recognised (row 1 needs Company Name / Company Number).' }; continue;
    }
    let idCol = headers.indexOf(ID_HEADER);
    if (idCol < 0) {
      idCol = headers.length; headers.push(ID_HEADER);
      await google.writeCells([{ range: a1(tab, `${colLetter(idCol + 1)}1`), values: [[ID_HEADER]] }]);
    }
    const existingRows = await db.leadsForTab(tab);
    const known = new Map(existingRows.map((lead) => [String(lead.id), lead]));
    const stamp = new Date().toISOString();
    const fresh = []; const updates = []; const ids = [];
    for (const row of values.slice(1)) {
      const { fields, id } = parseSheetRow(headers, row);
      const blank = !fields.company_name && !fields.company_number && !fields.owner_number;
      if (blank) { ids.push(id); continue; }
      if (id && known.has(id)) {
        const existingLead = known.get(id);
        ids.push(id);
        const dbIsSynced = Boolean(existingLead.synced_at) &&
          Date.parse(existingLead.updated_at) <= Date.parse(existingLead.synced_at);
        // Do not overwrite app changes that have not yet reached the Sheet.
        if (dbIsSynced && !sameSheetFields(fields, existingLead)) updates.push({ id, sheet_name: tab, fields });
        continue;
      }
      const newId = isUuid(id) ? id : crypto.randomUUID();
      // A missing DB row with a valid Lead ID is restored; unknown Sheet rows receive a new ID.
      fresh.push({ id: newId, sheet_name: tab, ...fields, updated_at: stamp, synced_at: stamp });
      ids.push(newId);
    }
    for (let i = 0; i < fresh.length; i += 200) await db.insertLeads(fresh.slice(i, i + 200));
    let updated = 0;
    for (let i = 0; i < updates.length; i += 100) updated += await db.updateLeadsFromSheet(updates.slice(i, i + 100));
    if (fresh.length) {
      const L = colLetter(idCol + 1);
      await google.writeCells([{ range: a1(tab, `${L}2:${L}${ids.length + 1}`), values: ids.map((x) => [x]) }]);
    }
    summary[tab] = { rowsRead: values.length - 1, imported: fresh.length, updated };
  }
  return summary;
}

export async function runPush({ db, google, maxRounds = 5 }) {
  const out = { updated: 0, appended: 0, callEvents: 0, errors: {} };
  const existing = new Set((await google.tabs()).tabs);
  for (let round = 0; round < maxRounds; round++) {
    const dirty = await db.dirtyLeads(500);
    if (!dirty.length) break;
    const pushed = [];
    const byTab = new Map();
    for (const lead of dirty) byTab.set(lead.sheet_name, [...(byTab.get(lead.sheet_name) || []), lead]);
    for (const [tab, leads] of byTab) {
      if (!existing.has(tab)) { out.errors[tab] = 'Tab not found in the spreadsheet.'; continue; }
      const values = await google.read(tab);
      const headers = (values[0] || []).map(canonicalHeader);
      const idCol = headers.indexOf(ID_HEADER);
      if (idCol < 0) { out.errors[tab] = 'No "Lead ID" column yet. Run Import first; it stamps every row.'; continue; }
      const rowOf = new Map(values.slice(1).map((r, i) => [String(r[idCol] ?? '').trim(), i + 2]));
      const updates = []; const appends = [];
      for (const lead of leads) {
        const row = rowOf.get(lead.id);
        const cells = leadCells(headers, lead);
        if (!row) {
          appends.push(headers.map((_, i) => (i === idCol ? lead.id : cells.has(i) ? cells.get(i) : '')));
        } else {
          for (const [from, to] of runs(cells.keys())) {
            updates.push({
              range: a1(tab, `${colLetter(from + 1)}${row}:${colLetter(to + 1)}${row}`),
              values: [Array.from({ length: to - from + 1 }, (_, k) => cells.get(from + k))],
            });
          }
        }
        pushed.push(lead);
      }
      await google.writeCells(updates);
      await google.append(tab, appends);
      out.updated += leads.length - appends.length; out.appended += appends.length;
    }
    if (!pushed.length) break; // nothing could be pushed (e.g. only missing tabs): stop instead of looping on the same rows
    await db.markSynced(pushed);
  }
  const events = await db.unsyncedEvents(500);
  if (events.length) {
    if (!existing.has(EVENTS_TAB)) { await google.addTab(EVENTS_TAB); await google.append(EVENTS_TAB, [EVENT_HEADERS]); }
    await google.append(EVENTS_TAB, events.map((e) => [e.received_at, e.event_id, e.call_id, e.event_ts, e.event_type, e.from_number,
      e.to_number, e.extension, e.call_duration, e.system_disposition, e.agent_disposition].map((v) => v ?? '')));
    await db.markEventsSynced(events.map((e) => e.id));
    out.callEvents = events.length;
  }
  return out;
}

/** Adapter over a service-role Supabase client. */
export function supabaseSyncDb(svc) {
  const fail = (e) => { if (e) throw new Error(e.message); };
  return {
    async leadsForTab(tab) {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await svc.from('leads').select('*').eq('sheet_name', tab).order('seq').range(from, from + 999);
        fail(error); rows.push(...data);
        if (data.length < 1000) return rows;
      }
    },
    async insertLeads(rows) { fail((await svc.from('leads').insert(rows)).error); },
    async updateLeadsFromSheet(rows) {
      const { data, error } = await svc.rpc('sync_import_sheet_updates', { p_rows: rows });
      fail(error);
      return Number(data) || 0;
    },
    async dirtyLeads(limit) { const { data, error } = await svc.rpc('sync_dirty_leads', { p_limit: limit }); fail(error); return data; },
    async markSynced(leads) {
      fail((await svc.rpc('sync_mark_synced', { p_ids: leads.map((l) => l.id), p_stamps: leads.map((l) => l.updated_at) })).error);
    },
    async unsyncedEvents(limit) {
      const { data, error } = await svc.from('call_events').select('*').is('synced_at', null).order('id').limit(limit); fail(error); return data;
    },
    async markEventsSynced(ids) { fail((await svc.from('call_events').update({ synced_at: new Date().toISOString() }).in('id', ids)).error); },
  };
}
