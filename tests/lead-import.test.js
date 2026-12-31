import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../web/js/lead-import.js', import.meta.url), 'utf8');
let batchCounter = 0;
const context = {
  window: {},
  crypto: { randomUUID: () => `123e4567-e89b-42d3-a456-42661417400${(++batchCounter) % 10}` },
  Uint8Array,
};
vm.runInNewContext(source, context);
const parsePastedLeads = context.window.ElvinLeadImport.parsePastedLeads;

test('paste parser maps common headers, combines city/state, and preserves extra sheet columns', () => {
  const result = parsePastedLeads([
    'Company Name\tCity\tState\tPhone\tOwner Number\tApollo Number\tFirst Name\tLast Name\tEmail\tLast Dialed\tLast Contacted\tSource\tTitle',
    'Acme Studio\tAustin\tTX\t727-555-0101\t727-555-0102\t727-555-0103\tJordan\tLee\tjordan@example.com\t2026-12-30\t2026-12-20\tApollo\tCEO',
    '\t\t\t\t\t\t\t\t\t\t\t\t',
  ].join('\n'));

  assert.equal(result.readyRows, 1);
  assert.equal(result.blankRows, 0, 'trailing empty clipboard rows are trimmed and ignored');
  assert.match(result.batchId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(result.rows[0].company_name, 'Acme Studio');
  assert.equal(result.rows[0].location, 'Austin, TX');
  assert.equal(result.rows[0].company_number, '727-555-0101');
  assert.equal(result.rows[0].owner_number, '727-555-0102, 727-555-0103');
  assert.equal(result.rows[0].contact_name, 'Jordan Lee');
  assert.equal(result.rows[0].last_dialed, '2026-12-30');
  assert.equal(context.window.ElvinLeadImport.normalizePhone('727-555-0101'), '+17275550101');
  assert.equal(context.window.ElvinLeadImport.normalizePhone('0044 20 7946 0958'), '+442079460958');
  assert.equal(context.window.ElvinLeadImport.normalizePhone('442079460958'), '');
  assert.deepEqual(JSON.parse(JSON.stringify(result.rows[0].custom_fields)), {
    'Last Contacted': '2026-12-20',
    Source: 'Apollo',
    Title: 'CEO',
    City: 'Austin',
    State: 'TX',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result.unmappedHeaders)), ['Last Contacted', 'Source', 'Title']);
});


test('paste parser maps Direct Number to owner phone numbers', () => {
  const result = parsePastedLeads([
    'Company Name\tCompany Number\tDirect Number\tTitle',
    'Acme Med Spa\t727-555-0101\t727-555-0102, +1 727-555-0103\tOwner',
  ].join('\n'));

  assert.equal(result.readyRows, 1);
  assert.equal(result.rows[0].company_number, '727-555-0101');
  assert.equal(result.rows[0].owner_number, '727-555-0102, +1 727-555-0103');
  assert.deepEqual(JSON.parse(JSON.stringify(result.rows[0].custom_fields)), { Title: 'Owner' });
});

test('paste parser handles duplicate Phone columns and removes duplicate phone numbers', () => {
  const result = parsePastedLeads([
    'Company\tPhone\tPhone\tName\tEmail\tEmail',
    'Acme\t727-555-0101\t727-555-0102\tJordan Lee\tjordan@example.com\tsecondary@example.com',
    'Beta\t727-555-0103\t727-555-0103\tSam Lee\tsam@example.com\tother@example.com',
  ].join('\n'));

  assert.equal(result.readyRows, 2);
  assert.equal(result.rows[0].company_name, 'Acme');
  assert.equal(result.rows[0].company_number, '727-555-0101');
  assert.equal(result.rows[0].owner_number, '727-555-0102');
  assert.equal(result.rows[1].owner_number, '727-555-0103');
  assert.equal(result.rows[0].email, 'jordan@example.com');
  assert.equal(result.rows[0].custom_fields['Email (2)'], 'secondary@example.com');
});

test('paste parser reads quoted CSV cells and skips rows without phones', () => {
  const result = parsePastedLeads([
    'Company Name,Phone,Email,Website',
    '"Acme, Inc",727-555-0101,hello@example.com,acme.example',
    'No Phone,,missing@example.com,',
    'Bad Phone,not-a-number,bad@example.com,',
  ].join('\n'));

  assert.equal(result.readyRows, 1);
  assert.equal(result.skippedNoPhone, 2);
  assert.equal(result.invalidPhoneCount, 1);
  assert.equal(result.rows[0].company_name, 'Acme, Inc');
  assert.equal(result.rows[0].website, 'acme.example');
});

test('paste parser rejects missing header or phone columns', () => {
  assert.throws(() => parsePastedLeads(''), /Paste your spreadsheet/);
  assert.throws(() => parsePastedLeads('Company Name\tEmail\nAcme\thello@example.com'), /No phone-number column/);
  assert.throws(() => parsePastedLeads('Company Name\tPhone\nAcme\t'), /No leads with phone numbers/);
});
