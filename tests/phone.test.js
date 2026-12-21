import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeE164, requireE164 } from '../supabase/functions/_shared/phone.js';

// Same vectors as tests/sql/10_tests.sql: the JS and SQL normalisers must agree.
const VECTORS = [
  ['(713) 528-0016', '+17135280016'], ['1-713-528-0016', '+17135280016'], ['+44 20 7946 0958', '+442079460958'],
  ['0044 20 7946 0958', '+442079460958'], ['12345', ''], ['442079460958', ''], ['', ''], [null, ''],
];
for (const [input, want] of VECTORS) test(`normalizeE164(${JSON.stringify(input)})`, () => assert.equal(normalizeE164(input), want));

test('requireE164 explains how to fix a bad number', () => {
  assert.throws(() => requireE164('12345', 'Caller ID'), /Caller ID is not a valid phone number/);
});
