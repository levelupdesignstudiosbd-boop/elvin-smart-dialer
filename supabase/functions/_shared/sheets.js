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


const PHONE_COLOR_RGB = {
  orange: { red: 245 / 255, green: 158 / 255, blue: 11 / 255 },
  green: { red: 22 / 255, green: 163 / 255, blue: 74 / 255 },
  red: { red: 220 / 255, green: 38 / 255, blue: 38 / 255 },
  blue: { red: 37 / 255, green: 99 / 255, blue: 235 / 255 },
};

function phoneDigits(value) { return String(value ?? '').replace(/\D/g, ''); }
function splitPhoneValues(value) {
  return String(value ?? '').split(/[,;|/\n]+/).map((item) => item.trim()).filter(Boolean);
}
function uniquePhoneValues(values) {
  const seen = new Set();
  return values.filter((value) => {
    const digits = phoneDigits(value);
    const key = digits.length === 10 ? `1${digits}` : digits;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function phoneColorLookupKeys(value) {
  const digits = phoneDigits(value);
  if (!digits) return [];
  const keys = [digits];
  if (digits.length === 10) keys.push(`1${digits}`);
  if (digits.length === 11 && digits.startsWith('1')) keys.push(digits.slice(1));
  return keys;
}

/** Rich-text runs colour each phone separately, including multiple owner numbers in one Sheet cell. */
export function phoneColorRuns(value, phoneColors = {}) {
  const text = String(value ?? '');
  if (!text) return [];
  const colours = new Map();
  for (const [number, colour] of Object.entries(phoneColors || {})) {
    if (PHONE_COLOR_RGB[colour]) {
      for (const key of phoneColorLookupKeys(number)) colours.set(key, colour);
    }
  }

  const runs = [];
  const parts = text.split(/([,;|\/\n]+)/);
  let offset = 0;
  for (const part of parts) {
    if (!/^[,;|\/\n]+$/.test(part)) {
      const leading = part.match(/^\s*/)?.[0].length || 0;
      const phone = part.trim();
      const colour = phoneColorLookupKeys(phone).map((key) => colours.get(key)).find(Boolean);
      if (phone && colour) {
        const startIndex = offset + leading;
        const endIndex = startIndex + phone.length;
        runs.push({ startIndex, format: { foregroundColor: PHONE_COLOR_RGB[colour] } });
        // Restore the cell's normal text style after this phone number.
        if (endIndex < text.length) runs.push({ startIndex: endIndex, format: {} });
      }
    }
    offset += part.length;
  }
  return runs.sort((a, b) => a.startIndex - b.startIndex);
}

const ALIASES = {
  // Company identity and company-level phone numbers.
  company: 'Company Name', 'comapny name': 'Company Name', comapny: 'Company Name',
  'company/channel': 'Company Name', 'company/channel name': 'Company Name', 'channel name': 'Company Name',
  number: 'Company Number', phone: 'Company Number', 'phone number': 'Company Number',
  'phone numbers': 'Company Number', 'ph: number': 'Company Number', 'company phone': 'Company Number', 'company phone number': 'Company Number',
  'company number(s)': 'Company Number', 'company phone numbers': 'Company Number',
  // Owner / contact phone numbers.
  'owner number(s)': 'Owner Number', 'owner numbers': 'Owner Number', 'owner phone': 'Owner Number',
  'owner phone number': 'Owner Number', 'owner phone numbers': 'Owner Number',
  'direct number': 'Owner Number', 'direct phone': 'Owner Number', 'direct dial': 'Owner Number', 'direct line': 'Owner Number',
  'apollo number': 'Owner Number',
  'contact out number': 'Owner Number', mobile: 'Owner Number', 'p1 phones': 'Owner Number',
  'p2 phones': 'Owner Number', 'p3 phones': 'Owner Number', 'number 1': 'Owner Number',
  'number 2': 'Owner Number', 'number 3': 'Owner Number', 'phone 2': 'Owner Number', 'phone 3': 'Owner Number',
  // Contact, CRM and web fields.
  'contact name': 'Name',
  'contact email': 'Email', 'email address': 'Email', emails: 'Email',
  'email 1': 'Email', 'email 2': 'Email', 'email 3': 'Email', 'email 4': 'Email',
  'p1 emails': 'Email', 'p2 emails': 'Email', 'p3 emails': 'Email',
  'website url': 'Website', 'web site': 'Website', wesbite: 'Website', url: 'Website', link: 'Website',
  status: 'Lead Status', notes: 'Note', comments: 'Note', 'followup comment': 'Note',
  city: 'Location', state: 'Location', linkedin: 'LinkedIn URL', linkdin: 'LinkedIn URL',
  'linkdin url': 'LinkedIn URL', 'linked in': 'LinkedIn URL',
  'person on call': 'Person On call', 'person on-call': 'Person On call',
  'follow up': 'Next Follow-up', 'follow up date': 'Next Follow-up',
  followup: 'Next Follow-up', 'followup date': 'Next Follow-up', 'follow-up date': 'Next Follow-up',
  'next follow up': 'Next Follow-up',
};
const norm = (h) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const BY_NORM = new Map([...COLUMNS.map((c) => c[0]), ID_HEADER].map((h) => [norm(h), h]));

export const canonicalHeader = (h) => ALIASES[norm(h)] || BY_NORM.get(norm(h)) || String(h ?? '').trim();

// When a source tab has more than one generic phone column, use the first as the
// company line and retain subsequent phone columns as owner/contact lines.
export function canonicalizeHeaders(rawHeaders) {
  const raw = rawHeaders.map((h) => String(h ?? '').trim());
  const mapped = raw.map(canonicalHeader);
  const companyIndexes = mapped.map((h, i) => h === 'Company Number' ? i : -1).filter((i) => i >= 0);
  const explicitCompany = raw.findIndex((h) => ['company number', 'company number(s)', 'company phone', 'company phone number', 'company phone numbers'].includes(norm(h)));
  const primaryCompany = explicitCompany >= 0 ? explicitCompany : companyIndexes[0];
  for (const i of companyIndexes) {
    if (i !== primaryCompany) mapped[i] = 'Owner Number';
  }
  return mapped;
}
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
  const raw = headers.map((header) => String(header ?? '').trim());
  const mapped = canonicalizeHeaders(raw);
  for (const [header, column, kind] of COLUMNS) {
    if (header === 'Location' || header === 'Company Number' || header === 'Owner Number') continue;
    const i = mapped.indexOf(header);
    // A column removed from the Sheet is not an instruction to erase its database value.
    if (i >= 0) fields[column] = parseCell(kind, row[i]);
  }
  const companyPhoneIndex = mapped.indexOf('Company Number');
  if (companyPhoneIndex >= 0) fields.company_number = parseCell('', row[companyPhoneIndex]);
  const ownerPhoneIndexes = mapped.map((header, index) => header === 'Owner Number' ? index : -1).filter((index) => index >= 0);
  if (ownerPhoneIndexes.length) {
    fields.owner_number = uniquePhoneValues(ownerPhoneIndexes.flatMap((index) => splitPhoneValues(row[index]))).join(', ');
  }

  const explicitLocation = raw.findIndex((header) => norm(header) === 'location');
  const cityIndex = raw.findIndex((header) => norm(header) === 'city');
  const stateIndex = raw.findIndex((header) => norm(header) === 'state');
  if (explicitLocation >= 0) {
    fields.location = parseCell('', row[explicitLocation]);
  } else if (cityIndex >= 0 || stateIndex >= 0) {
    fields.location = [cityIndex, stateIndex]
      .filter((index) => index >= 0)
      .map((index) => String(row[index] ?? '').trim())
      .filter(Boolean)
      .join(', ');
  } else {
    const locationIndex = mapped.indexOf('Location');
    if (locationIndex >= 0) fields.location = parseCell('', row[locationIndex]);
  }

  const idAt = mapped.indexOf(ID_HEADER);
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
  return COLUMNS
    .filter(([, column]) => Object.prototype.hasOwnProperty.call(fields, column))
    .every(([, column, kind]) => sameSheetValue(kind, fields[column], lead[column]));
}

// Recover a Sheet row when its Lead ID cell was cleared. A phone must overlap,
// the primary Company Number must agree, and populated identity fields may not conflict.
function identityScore(fields, lead) {
  const digits = (value) => String(value ?? '').replace(/\D/g, '');
  const phones = (record) => {
    const all = [record.company_number, ...String(record.owner_number ?? '').split(/[,;|\n/]+/)];
    return new Set(all.map(digits).filter(Boolean));
  };
  const leftPhones = phones(fields);
  const rightPhones = phones(lead);
  if (![...leftPhones].some((phone) => rightPhones.has(phone))) return 0;

  const leftCompany = digits(fields.company_number);
  const rightCompany = digits(lead.company_number);
  if (leftCompany && rightCompany && leftCompany !== rightCompany) return 0;
  // An exact primary company-number match remains reliable if the Sheet user
  // intentionally cleared or renamed the company/contact text fields.
  if (leftCompany && rightCompany && leftCompany === rightCompany) return 10;

  const normalise = (value, column) => {
    let result = String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (column === 'website' || column === 'linkedin_url') {
      result = result.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
    }
    return result;
  };
  const identifiers = ['company_name', 'contact_name', 'email', 'website', 'linkedin_url'];
  let agreements = 0;
  let leftHasIdentifier = false;
  let rightHasIdentifier = false;
  for (const column of identifiers) {
    const hasSheetColumn = Object.prototype.hasOwnProperty.call(fields, column);
    const left = hasSheetColumn ? normalise(fields[column], column) : '';
    const right = normalise(lead[column], column);
    if (left) leftHasIdentifier = true;
    if (right) rightHasIdentifier = true;
    if (left && right) {
      if (left !== right) return 0;
      agreements++;
    }
  }
  if (agreements) return agreements;
  return !leftHasIdentifier && !rightHasIdentifier ? 1 : 0;
}
/** Cells we own on one lead: Map(column index -> value). Columns the team added themselves are never touched. */
export function leadCells(sourceHeaders, lead) {
  const cells = new Map();
  const raw = sourceHeaders.map((header) => String(header ?? '').trim());
  const headers = canonicalizeHeaders(raw);
  for (const [header, column, kind] of COLUMNS) {
    if (header === 'Location' || header === 'Owner Number') continue;
    const i = headers.indexOf(header);
    if (i >= 0) cells.set(i, cellValue(kind, lead[column]));
  }
  const ownerPhoneIndexes = headers.map((header, index) => header === 'Owner Number' ? index : -1).filter((index) => index >= 0);
  if (ownerPhoneIndexes.length) {
    const ownerPhones = splitPhoneValues(lead.owner_number);
    if (ownerPhoneIndexes.length === 1) cells.set(ownerPhoneIndexes[0], ownerPhones.join(', '));
    else ownerPhoneIndexes.forEach((index, phoneIndex) => cells.set(index, ownerPhones[phoneIndex] || ''));
  }

  const explicitLocation = raw.findIndex((header) => norm(header) === 'location');
  const cityIndex = raw.findIndex((header) => norm(header) === 'city');
  const stateIndex = raw.findIndex((header) => norm(header) === 'state');
  if (explicitLocation >= 0) {
    cells.set(explicitLocation, cellValue('', lead.location));
  } else if (cityIndex >= 0 || stateIndex >= 0) {
    const parts = String(lead.location ?? '').split(',').map((part) => part.trim());
    if (cityIndex >= 0) cells.set(cityIndex, parts[0] || '');
    if (stateIndex >= 0) cells.set(stateIndex, parts.slice(1).join(', '));
  } else {
    const locationIndex = headers.indexOf('Location');
    if (locationIndex >= 0) cells.set(locationIndex, cellValue('', lead.location));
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
  let sheetIds = new Map();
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
      const m = await api('?fields=properties.title,sheets.properties.sheetId,sheets.properties.title');
      const sheets = (m.sheets || []).map((s) => ({ title: s.properties.title, sheetId: s.properties.sheetId }));
      sheetIds = new Map(sheets.map((s) => [s.title, s.sheetId]));
      return { title: m.properties?.title || '', tabs: sheets.map((s) => s.title), sheets };
    },
    async read(tab) {
      const r = await api(`/values/${encodeURIComponent(a1(tab, 'A1:ZZ'))}?valueRenderOption=FORMATTED_VALUE`);
      return r.values || [];
    },
    async writeCells(data) {
      for (let i = 0; i < data.length; i += 300) await post('/values:batchUpdate', { valueInputOption: 'RAW', data: data.slice(i, i + 300) });
    },
    async append(tab, rows) {
      if (!rows.length) return null;
      const result = await post(`/values/${encodeURIComponent(a1(tab, 'A1'))}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: rows });
      return result.updates?.updatedRange || null;
    },
    async formatPhoneColors(tab, cells) {
      const id = sheetIds.get(tab);
      if (!Number.isInteger(id)) throw new Error(`Could not find the Google Sheets tab ID for "${tab}".`);
      const requests = cells.map(({ row, column, textFormatRuns }) => ({
        updateCells: {
          range: { sheetId: id, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: column, endColumnIndex: column + 1 },
          rows: [{ values: [{ textFormatRuns }] }],
          fields: 'textFormatRuns',
        },
      }));
      for (let i = 0; i < requests.length; i += 300) {
        await post(':batchUpdate', { requests: requests.slice(i, i + 300) });
      }
    },
    addTab: (title) => post(':batchUpdate', { requests: [{ addSheet: { properties: { title } } }] }),
  };
}

// ---------------------------------------------------------------- sync runs
// db = { leadsForTab(tab), insertLeads(rows), updateLeadsFromSheet(rows), dirtyLeads(limit), markSynced(leads), unsyncedEvents(limit), markEventsSynced(ids) }

export async function runImport({ db, google, tabs }) {
  const summary = {};
  const existingTabs = new Set((await google.tabs()).tabs);
  for (const tab of tabs) {
    if (!existingTabs.has(tab)) { summary[tab] = { error: 'Tab not found in the spreadsheet.' }; continue; }
    const values = await google.read(tab);
    const rawHeaders = (values[0] || []).map((header) => String(header ?? '').trim());
    const headers = canonicalizeHeaders(rawHeaders);
    if (!headers.includes('Company Number') && !headers.includes('Company Name')) {
      summary[tab] = { error: 'Header row not recognised (row 1 needs Company Name / Company Number).' };
      continue;
    }

    let idCol = headers.indexOf(ID_HEADER);
    let addedIdColumn = false;
    if (idCol < 0) {
      idCol = headers.length;
      headers.push(ID_HEADER);
      rawHeaders.push(ID_HEADER);
      addedIdColumn = true;
      await google.writeCells([{ range: a1(tab, `${colLetter(idCol + 1)}1`), values: [[ID_HEADER]] }]);
    }

    const existingRows = await db.leadsForTab(tab);
    const known = new Map(existingRows.map((lead) => [String(lead.id), lead]));
    // Prefer active and newest copies when recovering a repeatedly imported row.
    const candidates = existingRows.slice().sort((left, right) =>
      Number(Boolean(left.archived_at)) - Number(Boolean(right.archived_at)) ||
      Number(right.seq || 0) - Number(left.seq || 0)
    );
    const claimed = new Set();
    const stamp = new Date().toISOString();
    const fresh = [];
    const updates = [];
    const seenIds = [];
    const idValues = [];
    let matched = 0;

    for (const row of values.slice(1)) {
      const parsed = parseSheetRow(rawHeaders, row);
      const fields = parsed.fields;
      const originalId = parsed.id;
      const blank = !fields.company_name && !fields.company_number && !fields.owner_number &&
        !fields.contact_name && !fields.email && !fields.website && !fields.linkedin_url;
      if (blank) {
        idValues.push('');
        continue;
      }

      let existingLead = originalId && known.has(originalId) && !claimed.has(originalId)
        ? known.get(originalId)
        : null;
      let restoredByIdentity = false;
      if (!existingLead) {
        existingLead = candidates.find((candidate) =>
          !claimed.has(String(candidate.id)) && identityScore(fields, candidate) > 0
        ) || null;
        restoredByIdentity = Boolean(existingLead);
      }

      if (!existingLead) {
        const newId = isUuid(originalId) && !known.has(originalId) ? originalId : crypto.randomUUID();
        fresh.push({ id: newId, sheet_name: tab, ...fields, updated_at: stamp, synced_at: stamp });
        seenIds.push(newId);
        idValues.push(newId);
        continue;
      }

      const leadId = String(existingLead.id);
      claimed.add(leadId);
      seenIds.push(leadId);
      idValues.push(leadId);
      if (restoredByIdentity) matched++;

      const dbIsSynced = Boolean(existingLead.synced_at) &&
        Date.parse(existingLead.updated_at) <= Date.parse(existingLead.synced_at);
      // Unsynced dashboard edits still win over older Sheet values.
      if (dbIsSynced && !sameSheetFields(fields, existingLead)) {
        updates.push({ id: leadId, sheet_name: tab, fields });
      }
    }

    for (let i = 0; i < fresh.length; i += 200) await db.insertLeads(fresh.slice(i, i + 200));
    let updated = 0;
    for (let i = 0; i < updates.length; i += 100) updated += await db.updateLeadsFromSheet(updates.slice(i, i + 100));

    // Rewrite the complete ID column when IDs were restored, generated or cleared on blank rows.
    const idColumnLetter = colLetter(idCol + 1);
    const originalIds = values.slice(1).map((row) => String(row[idCol] ?? '').trim());
    const idsChanged = addedIdColumn || idValues.some((id, index) => id !== originalIds[index]);
    if (idsChanged && idValues.length) {
      await google.writeCells([{
        range: a1(tab, `${idColumnLetter}2:${idColumnLetter}${idValues.length + 1}`),
        values: idValues.map((id) => [id]),
      }]);
    }

    // The Sheet is the row-set source of truth. Archive removed copies, never delete call history.
    const reconciliation = await db.reconcileSheetRows(tab, seenIds);
    summary[tab] = {
      rowsRead: values.length - 1,
      imported: fresh.length,
      updated,
      matched,
      archived: Number(reconciliation?.archived) || 0,
      revived: Number(reconciliation?.revived) || 0,
      protected: Number(reconciliation?.protected) || 0,
      activeRows: Number(reconciliation?.activeRows) || seenIds.length,
    };
  }
  return summary;
}

/**
 * Append already-normalized clipboard leads to one authenticated profile's assigned tab.
 * The caller supplies deterministic Lead IDs so retrying the same batch is idempotent.
 * Existing columns and team-added data are preserved; missing populated fields are added at the right.
 */
export async function appendPastedRowsToTab({ google, sheetName, rows }) {
  if (!String(sheetName || '').trim()) throw new Error('Your account does not have an assigned Sheet tab.');
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) throw new Error('Import must contain between 1 and 500 leads.');
  const ids = new Set();
  for (const lead of rows) {
    if (!lead || !isUuid(lead.id)) throw new Error('A valid import batch ID is required. Please sort the pasted data again.');
    if (ids.has(lead.id)) throw new Error('The import contains duplicate row IDs. Please sort the pasted data again.');
    ids.add(lead.id);
    if (!String(lead.company_number || '').trim() && !String(lead.owner_number || '').trim()) {
      throw new Error('Every imported lead must have at least one phone number.');
    }
  }

  const meta = await google.tabs();
  if (!meta.tabs.includes(sheetName)) throw new Error(`Your assigned Sheet tab "${sheetName}" was not found.`);
  let values = await google.read(sheetName);
  if (!values.length || !(values[0] || []).some((v) => String(v ?? '').trim())) {
    throw new Error(`The header row in "${sheetName}" is empty. Ask your supervisor to check the Sheet tab.`);
  }

  let rawHeaders = (values[0] || []).map((v) => String(v ?? '').trim());
  let headers = canonicalizeHeaders(rawHeaders);
  const additions = [];
  // Keep the existing importer contract stable even when pasted rows contain owner lines only.
  if (!headers.includes('Company Name')) additions.push('Company Name');
  if (!headers.includes('Company Number')) additions.push('Company Number');
  for (const [header, column] of COLUMNS) {
    if (['Company Name', 'Company Number'].includes(header)) continue;
    if (rows.some((lead) => String(lead[column] ?? '').trim()) && !headers.includes(header)) additions.push(header);
  }
  const normaliseCustom = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const customHeaderIndex = (requested) => {
    const key = normaliseCustom(requested);
    const exact = rawHeaders.findIndex((header) => normaliseCustom(header) === key);
    if (exact >= 0) return exact;
    const duplicate = String(requested).match(/^(.*) \((\d+)\)$/);
    if (!duplicate) return -1;
    const base = normaliseCustom(duplicate[1]);
    const occurrence = Number(duplicate[2]);
    const matches = rawHeaders.map((header, index) => normaliseCustom(header) === base ? index : -1).filter((index) => index >= 0);
    return matches[occurrence - 1] ?? -1;
  };
  const pastedCustomHeaders = [...new Set(rows.flatMap((lead) =>
    lead.custom_fields && typeof lead.custom_fields === 'object' ? Object.keys(lead.custom_fields) : []
  ))];
  const destinationHasCityOrState = rawHeaders.some((header) => ['city', 'state'].includes(normaliseCustom(header)));
  const pendingCustomHeaderKeys = new Set();
  for (const header of pastedCustomHeaders) {
    const key = normaliseCustom(header);
    if (['city', 'state'].includes(key) && !destinationHasCityOrState) continue;
    if (key && key !== 'lead id' && customHeaderIndex(header) < 0 && !pendingCustomHeaderKeys.has(key)) {
      additions.push(header);
      pendingCustomHeaderKeys.add(key);
    }
  }
  if (!headers.includes(ID_HEADER)) additions.push(ID_HEADER);
  if (additions.length) {
    const start = rawHeaders.length;
    await google.writeCells([{
      range: a1(sheetName, `${colLetter(start + 1)}1:${colLetter(start + additions.length)}1`),
      values: [additions],
    }]);
    rawHeaders = rawHeaders.concat(additions);
    headers = canonicalizeHeaders(rawHeaders);
  }

  const idCol = headers.indexOf(ID_HEADER);
  const companyCol = headers.indexOf('Company Name');
  const companyPhoneCol = headers.indexOf('Company Number');
  const ownerPhoneCol = headers.indexOf('Owner Number');
  if (companyCol < 0 && companyPhoneCol < 0 && ownerPhoneCol < 0) {
    throw new Error('Your assigned Sheet tab needs a Company, Company Name, or phone-number header.');
  }
  // Read again after creating any missing headers, then skip Lead IDs already appended by a prior retry.
  values = await google.read(sheetName);
  const existingIds = new Set(values.slice(1).map((row) => String(row[idCol] ?? '').trim()).filter(Boolean));
  const pending = rows.filter((lead) => !existingIds.has(lead.id));
  if (!pending.length) return { appended: 0, skippedExisting: rows.length, range: '' };

  const width = rawHeaders.length;
  const output = pending.map((lead) => {
    const row = Array(width).fill('');
    for (const [header, column, kind] of COLUMNS) {
      if (header === 'Owner Number') continue;
      const explicitLocationIndex = header === 'Location'
        ? rawHeaders.findIndex((candidate) => normaliseCustom(candidate) === 'location')
        : -1;
      const index = explicitLocationIndex >= 0 ? explicitLocationIndex : headers.indexOf(header);
      if (index < 0) continue;
      try { row[index] = cellValue(kind, lead[column]); }
      catch { row[index] = String(lead[column] ?? ''); }
    }
    const ownerPhoneIndexes = headers.map((header, index) => header === 'Owner Number' ? index : -1).filter((index) => index >= 0);
    if (ownerPhoneIndexes.length) {
      const ownerPhones = splitPhoneValues(lead.owner_number);
      if (ownerPhoneIndexes.length === 1) row[ownerPhoneIndexes[0]] = ownerPhones.join(', ');
      else ownerPhoneIndexes.forEach((index, phoneIndex) => { row[index] = ownerPhones[phoneIndex] || ''; });
    }
    for (const [header, value] of Object.entries(lead.custom_fields || {})) {
      const index = customHeaderIndex(header);
      if (index >= 0 && index !== idCol) row[index] = String(value ?? '');
    }
    // A paste can fill an existing Owner Name column while the canonical Name
    // column remains available to the current dialer importer.
    const ownerNameIndex = rawHeaders.findIndex((header) => ['owner name', 'owners name'].includes(normaliseCustom(header)));
    if (ownerNameIndex >= 0 && ownerNameIndex !== idCol && lead.contact_name) row[ownerNameIndex] = lead.contact_name;
    row[idCol] = lead.id;
    return row;
  });
  const range = await google.append(sheetName, output);
  return { appended: pending.length, skippedExisting: rows.length - pending.length, range: range || '' };
}

export async function runPush({ db, google, maxRounds = 5, sheetName = null, includeEvents = true }) {
  if (sheetName !== null && !String(sheetName).trim()) throw new Error('A Sheet tab scope is required.');
  const out = { updated: 0, appended: 0, callEvents: 0, errors: {} };
  const existing = new Set((await google.tabs()).tabs);
  for (let round = 0; round < maxRounds; round++) {
    const dirty = await db.dirtyLeads(500, sheetName);
    if (sheetName !== null && dirty.some((lead) => lead.sheet_name !== sheetName)) {
      throw new Error('Scoped Sheet push returned a lead from another tab.');
    }
    if (!dirty.length) break;
    const pushed = [];
    const byTab = new Map();
    for (const lead of dirty) byTab.set(lead.sheet_name, [...(byTab.get(lead.sheet_name) || []), lead]);
    for (const [tab, leads] of byTab) {
      if (!existing.has(tab)) { out.errors[tab] = 'Tab not found in the spreadsheet.'; continue; }
      const values = await google.read(tab);
      const rawHeaders = values[0] || [];
      const headers = canonicalizeHeaders(rawHeaders);
      const idCol = headers.indexOf(ID_HEADER);
      if (idCol < 0) { out.errors[tab] = 'No "Lead ID" column yet. Run Import first; it stamps every row.'; continue; }
      const rowOf = new Map(values.slice(1).map((r, i) => [String(r[idCol] ?? '').trim(), i + 2]));
      const updates = []; const appends = []; const appendLeads = []; const formatCells = [];
      const addPhoneFormatting = (lead, rowNumber) => {
        const companyColumn = headers.indexOf('Company Number');
        const companyValue = String(lead.company_number ?? '');
        if (companyColumn >= 0 && companyValue) {
          formatCells.push({ row: rowNumber, column: companyColumn, textFormatRuns: phoneColorRuns(companyValue, lead.phone_colors) });
        }
        const ownerColumns = headers.map((header, index) => header === 'Owner Number' ? index : -1).filter((index) => index >= 0);
        const ownerValues = splitPhoneValues(lead.owner_number);
        if (ownerColumns.length === 1 && ownerValues.length) {
          formatCells.push({ row: rowNumber, column: ownerColumns[0], textFormatRuns: phoneColorRuns(ownerValues.join(', '), lead.phone_colors) });
        } else {
          ownerColumns.forEach((column, index) => {
            if (ownerValues[index]) formatCells.push({ row: rowNumber, column, textFormatRuns: phoneColorRuns(ownerValues[index], lead.phone_colors) });
          });
        }
      };
      for (const lead of leads) {
        const row = rowOf.get(lead.id);
        const cells = leadCells(rawHeaders, lead);
        if (!row) {
          appends.push(headers.map((_, i) => (i === idCol ? lead.id : cells.has(i) ? cells.get(i) : '')));
          appendLeads.push(lead);
        } else {
          for (const [from, to] of runs(cells.keys())) {
            updates.push({
              range: a1(tab, `${colLetter(from + 1)}${row}:${colLetter(to + 1)}${row}`),
              values: [Array.from({ length: to - from + 1 }, (_, k) => cells.get(from + k))],
            });
          }
          addPhoneFormatting(lead, row);
        }
        pushed.push(lead);
      }
      await google.writeCells(updates);
      const appendRange = await google.append(tab, appends);
      const appendStart = appendRange ? Number(/![A-Z]+(\d+)/i.exec(appendRange)?.[1]) : NaN;
      const firstAppendRow = Number.isFinite(appendStart) ? appendStart : values.length + 1;
      appendLeads.forEach((lead, index) => addPhoneFormatting(lead, firstAppendRow + index));
      if (formatCells.length && typeof google.formatPhoneColors === 'function') {
        await google.formatPhoneColors(tab, formatCells);
      }
      out.updated += leads.length - appends.length; out.appended += appends.length;
    }
    if (!pushed.length) break; // nothing could be pushed (e.g. only missing tabs): stop instead of looping on the same rows
    await db.markSynced(pushed);
  }
  const events = includeEvents ? await db.unsyncedEvents(500) : [];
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
    async reconcileSheetRows(tab, ids) {
      const { data, error } = await svc.rpc('sync_reconcile_sheet_leads', { p_sheet_name: tab, p_seen_ids: ids });
      fail(error);
      return data || {};
    },
    async dirtyLeads(limit, sheetName = null) {
      const scoped = sheetName !== null;
      const { data, error } = scoped
        ? await svc.rpc('sync_dirty_leads_for_tab', { p_sheet_name: sheetName, p_limit: limit })
        : await svc.rpc('sync_dirty_leads', { p_limit: limit });
      fail(error); return data;
    },
    async markSynced(leads) {
      fail((await svc.rpc('sync_mark_synced', { p_ids: leads.map((l) => l.id), p_stamps: leads.map((l) => l.updated_at) })).error);
    },
    async unsyncedEvents(limit) {
      const { data, error } = await svc.from('call_events').select('*').is('synced_at', null).order('id').limit(limit); fail(error); return data;
    },
    async markEventsSynced(ids) { fail((await svc.from('call_events').update({ synced_at: new Date().toISOString() }).in('id', ids)).error); },
  };
}
