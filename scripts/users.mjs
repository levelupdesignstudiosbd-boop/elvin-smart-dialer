#!/usr/bin/env node
// Team management from your own computer (needs SUPABASE_SERVICE_ROLE_KEY in .env, never in Netlify).
//   node scripts/users.mjs seed                                   create the 5 existing people
//   node scripts/users.mjs add <username> "<Full name>" <admin|supervisor|agent> "<Sheet tab>" ["Role label"]
//   node scripts/users.mjs reset <username>                       new temporary password
//   node scripts/users.mjs disable <username> | enable <username>
//   node scripts/users.mjs assign <username> <+1305…> [<+1305…> …]   (one-off migration; day to day use the Supervisor tab)
import { randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { env } from './env.mjs';
import { normalizeE164 } from '../supabase/functions/_shared/phone.js';

const url = env('SUPABASE_URL'); const key = env('SUPABASE_SERVICE_ROLE_KEY'); const domain = env('AUTH_EMAIL_DOMAIN', 'elvindialer.com');
const [cmd, ...args] = process.argv.slice(2);

const TEAM = [ // same people, tabs and roles as the Apps Script version
  ['saif', 'Saif', 'admin', 'CEO / Admin', 'Sheet1'],
  ['muq', 'Muq Adam', 'supervisor', 'Manager / Supervisor', 'Sheet1'],
  ['arslan', 'Arslan Ashraf', 'agent', 'Dialing Agent', 'Arslan'],
  ['alizain', 'Ali Zain', 'agent', 'Dialing Agent', 'Ali Zain'],
  ['mahnoor', 'Mahnoor Wajid', 'agent', 'Dialing Agent', 'Mahnoor'],
];
const LABELS = { admin: 'CEO / Admin', supervisor: 'Manager / Supervisor', agent: 'Dialing Agent' };

const usage = () => { console.log(readUsage()); process.exit(cmd ? 1 : 0); };
const readUsage = () => `Commands: seed | add <username> "<Full name>" <admin|supervisor|agent> "<Sheet tab>" ["Role label"] | reset <username> | enable <username> | disable <username> | assign <username> <+number>...`;
if (!['seed', 'add', 'reset', 'enable', 'disable', 'assign'].includes(cmd)) usage();
if (!url || !key) { console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env first (see .env.example).'); process.exit(1); }

const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const tempPassword = () => randomBytes(9).toString('base64url');
const ok = (r) => { if (r.error) throw new Error(r.error.message); return r.data; };
const profileOf = async (username) => {
  const p = ok(await db.from('profiles').select('*').eq('username', String(username).toLowerCase()).maybeSingle());
  if (!p) throw new Error(`No such user: ${username}`);
  return p;
};

async function createPerson(username, name, role, label, sheet) {
  username = username.toLowerCase();
  if (!/^[a-z0-9_]{2,32}$/.test(username)) throw new Error('Username: 2-32 characters, a-z 0-9 _ only.');
  const exists = ok(await db.from('profiles').select('id').eq('username', username).maybeSingle());
  if (exists) { console.log(`- ${username}: already exists, skipped`); return null; }
  const password = tempPassword();
  const { data, error } = await db.auth.admin.createUser({ email: `${username}@${domain}`, password, email_confirm: true });
  if (error) throw new Error(`${username}: ${error.message}. (If this mentions the email format, set AUTH_EMAIL_DOMAIN to a real-looking domain such as yourcompany.com in .env AND in Netlify.)`);
  const privileged = role !== 'agent';
  const insert = await db.from('profiles').insert({
    id: data.user.id, username, full_name: name, role, role_label: label, sheet_name: sheet,
    all_numbers: privileged, mightycall_key_secret: `MIGHTYCALL_USER_KEY_${username.toUpperCase()}`,
  });
  if (insert.error) { await db.auth.admin.deleteUser(data.user.id); throw new Error(insert.error.message); }
  return { username, password, secret: `MIGHTYCALL_USER_KEY_${username.toUpperCase()}` };
}
const show = (rows) => {
  console.log('\nTemporary passwords (shown once; share privately):');
  for (const r of rows.filter(Boolean)) console.log(`  ${r.username.padEnd(10)} ${r.password}    MightyCall key secret: ${r.secret}`);
  console.log('\nNext: supabase secrets set <SECRET>=<that person\'s MightyCall user key>  (see README, step 5)');
};

try {
  if (cmd === 'seed') show(await Promise.all(TEAM.map((t) => createPerson(...t.slice(0, 2), t[2], t[3], t[4]))));
  else if (cmd === 'add') {
    const [username, name, role, sheet, label] = args;
    if (!username || !name || !LABELS[role] || !sheet) usage();
    show([await createPerson(username, name, role, label || LABELS[role], sheet)]);
  } else if (cmd === 'reset') {
    const p = await profileOf(args[0]); const password = tempPassword();
    ok({ error: (await db.auth.admin.updateUserById(p.id, { password })).error });
    console.log(`New temporary password for ${p.username}: ${password}`);
  } else if (cmd === 'enable' || cmd === 'disable') {
    const p = await profileOf(args[0]);
    ok({ error: (await db.from('profiles').update({ enabled: cmd === 'enable' }).eq('id', p.id)).error });
    console.log(`${p.username} ${cmd}d.`);
  } else if (cmd === 'assign') {
    const p = await profileOf(args[0]);
    const nums = args.slice(1).map((n) => ({ raw: n, e164: normalizeE164(n) }));
    const bad = nums.filter((n) => !n.e164);
    if (!nums.length || bad.length) throw new Error(`Provide valid numbers. Invalid: ${bad.map((b) => b.raw).join(', ') || '(none given)'}`);
    ok({ error: (await db.from('caller_assignments').upsert(nums.map((n) => ({ user_id: p.id, phone: n.e164 })))).error });
    console.log(`${p.username} may now dial from: ${nums.map((n) => n.e164).join(', ')}`);
  }
} catch (e) { console.error('Error:', e.message); process.exit(1); }
