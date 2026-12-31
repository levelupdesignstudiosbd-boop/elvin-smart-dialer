-- Scenario tests. Any failed assert raises and aborts the run (psql -v ON_ERROR_STOP=1).
create function t_as(u uuid) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', u)::text, false); execute 'set role authenticated'; end $$;
create function t_su() returns void language plpgsql as $$ begin execute 'reset role'; end $$;
create function t_eq(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin if got is distinct from want then raise exception 'ASSERT % : got <%> want <%>', label, got, want; end if; end $$;
-- Runs sql; passes only if it fails with a message containing `expect`.
create function t_fails(label text, q text, expect text) returns void language plpgsql as $$
declare m text;
begin
  begin execute q; exception when others then get stacked diagnostics m = message_text;
    if position(expect in m) = 0 then raise exception 'ASSERT % : wrong error <%> (wanted <%>)', label, m, expect; end if; return;
  end;
  raise exception 'ASSERT % : expected failure containing <%> but it succeeded', label, expect;
end $$;

-- ---- pure helpers
select t_eq('e164 us10', private.norm_e164('(713) 528-0016'), '+17135280016');
select t_eq('e164 us11', private.norm_e164('1-713-528-0016'), '+17135280016');
select t_eq('e164 plus', private.norm_e164('+44 20 7946 0958'), '+442079460958');
select t_eq('e164 00', private.norm_e164('0044 20 7946 0958'), '+442079460958');
select t_eq('e164 short', private.norm_e164('12345'), '');
select t_eq('e164 intl-no-plus', private.norm_e164('442079460958'), '');
select t_eq('split', private.split_phones(' a, b;c|d/e' || E'\n' || 'f ,, '), array['a','b','c','d','e','f']);
select t_eq('phone_options dedupe+labels',
  (select jsonb_agg(o ->> 'label') from jsonb_array_elements(private.phone_options('202-555-0101', '202-555-0101, 202-555-0102, 12345')) o)::text,
  '["Company Number", "Owner Number 2", "Owner Number 3"]');
select t_eq('phone_options normalized flag',
  (private.phone_options('', '12345') -> 0 ->> 'normalized'), '');
select t_eq('queue new blank', private.queue_match('  ', 'new'), true);
select t_eq('queue new voicemail excluded', private.queue_match('Voicemail', 'new'), false);
select t_eq('queue vm variants', private.queue_match('Voice-Mail 3', 'voicemail') and private.queue_match('voice mail', 'voicemail') and private.queue_match('Voicemail 2', 'voicemail'), true);
select t_eq('queue vm excludes blank', private.queue_match('', 'voicemail'), false);
select t_eq('clean_colors',
  private.clean_colors('{"2025550101":"GREEN","+12025550102":"red","bogus":"blue","+12025550101x":"pink","2025550999":"blue"}',
                       private.phone_options('202-555-0101', '202-555-0102')),
  '{"+12025550101":"green","+12025550102":"red"}'::jsonb);

-- ---- seed
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'saif@x'), ('00000000-0000-0000-0000-0000000000a2', 'muq@x'),
  ('00000000-0000-0000-0000-0000000000b1', 'arslan@x'), ('00000000-0000-0000-0000-0000000000b2', 'ali@x');
insert into public.profiles (id, username, full_name, role, role_label, sheet_name, all_numbers) values
  ('00000000-0000-0000-0000-0000000000a1', 'saif', 'Saif', 'admin', 'CEO / Admin', 'Sheet1', true),
  ('00000000-0000-0000-0000-0000000000a2', 'muq', 'Muq Adam', 'supervisor', 'Manager / Supervisor', 'Sheet1', true),
  ('00000000-0000-0000-0000-0000000000b1', 'arslan', 'Arslan Ashraf', 'agent', 'Dialing Agent', 'Arslan', false),
  ('00000000-0000-0000-0000-0000000000b2', 'alizain', 'Ali Zain', 'agent', 'Dialing Agent', 'Ali Zain', false);
insert into public.leads (sheet_name, company_name, company_number, owner_number, lead_status, do_not_call) values
  ('Arslan', 'L1 blank', '202-555-0101', '', '', ''),
  ('Arslan', 'L2 owner only', '', '202-555-0102, 202-555-0103', '', ''),
  ('Arslan', 'L3 bad phone', '12345', '', '', ''),
  ('Arslan', 'L4 voicemail', '202-555-0104', '', 'Voicemail 2', ''),
  ('Arslan', 'L5 dnc', '202-555-0105', '', '', 'Yes'),
  ('Ali Zain', 'A1 other agent', '202-555-0199', '', '', '');

-- ---- A: locked tables, queue order, isolation (read-only)
do $t$
declare
  arslan uuid := '00000000-0000-0000-0000-0000000000b1';
  s jsonb; l1 bigint; l2 bigint; l4 bigint; a1 bigint;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  select seq into l2 from public.leads where company_name = 'L2 owner only';
  select seq into l4 from public.leads where company_name = 'L4 voicemail';
  select seq into a1 from public.leads where company_name = 'A1 other agent';
  perform t_as(arslan);
  perform t_fails('no table read', 'select * from public.leads', 'permission denied');
  perform t_fails('no private schema', 'select private.me()', 'permission denied');

  s := public.dialer_get_state(0, 'new');
  perform t_eq('new total', (s ->> 'totalLeads')::int, 2);
  perform t_eq('new remaining', (s ->> 'remaining')::int, 2);
  perform t_eq('first lead', s -> 'currentLead' ->> 'companyName', 'L1 blank');
  perform t_eq('preview size', jsonb_array_length(s -> 'leads'), 2);
  s := public.dialer_get_state(l1, 'new');
  perform t_eq('after L1 -> L2', s -> 'currentLead' ->> 'companyName', 'L2 owner only');
  perform t_eq('owner-only lead dials its owner number', s -> 'currentLead' ->> 'phoneNumber', '202-555-0102');
  s := public.dialer_get_state(l2, 'new');
  perform t_eq('queue wraps to L1', s -> 'currentLead' ->> 'companyName', 'L1 blank');
  s := public.dialer_get_state(l1 - 1, 'new');
  perform t_eq('refresh keeps the current lead', s -> 'currentLead' ->> 'companyName', 'L1 blank');
  s := public.dialer_get_state(0, 'voicemail');
  perform t_eq('voicemail total', (s ->> 'totalLeads')::int, 1);
  perform t_eq('voicemail current', s -> 'currentLead' ->> 'companyName', 'L4 voicemail');
  perform t_eq('queue label', s ->> 'queueModeLabel', 'Voicemail Dialing');
  perform t_eq('no undo yet', (public.dialer_get_state(0, 'new') ->> 'undoAvailable')::boolean, false);

  perform t_fails('other agents lead', format('select public.dialer_get_lead(%s, ''new'')', a1), 'Invalid lead row');
  perform t_fails('ineligible lead', format('select public.dialer_get_lead(%s, ''new'')', l4), 'not in the selected New Dialing queue');
  perform t_su();
end $t$;

-- ---- B: dial lifecycle
do $t$
declare
  arslan uuid := '00000000-0000-0000-0000-0000000000b1';
  r jsonb; l1 bigint; lead jsonb;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  perform t_as(arslan);
  perform t_fails('claim requires an explicitly selected lead line', format('select public.dialer_claim_call(%s, null, ''new'')', l1), 'Select a specific Company Number or Owner Number');
  r := public.dialer_claim_call(l1, '202-555-0101', 'new');
  perform t_eq('claim normalises number', r ->> 'to', '+12025550101');
  perform t_fails('double dial is blocked', format('select public.dialer_claim_call(%s, ''202-555-0101'', ''new'')', l1), 'Another dial request');
  perform public.dialer_release_call(l1);
  perform t_fails('destination must be one of the lead numbers', format('select public.dialer_claim_call(%s, ''999-999-9999'', ''new'')', l1), 'Choose one of the Company Number');
  perform public.dialer_claim_call(l1, '202-555-0101', 'new');
  perform public.dialer_mark_call_started(l1, '+13055550000', 'call-1');
  perform t_su();
  perform t_eq('status', (select lead_status from public.leads where seq = l1), 'Call Initiated');
  perform t_eq('attempts', (select attempts from public.leads where seq = l1), 1);
  perform t_eq('caller id remembered', (select selected_caller_id from public.profiles where id = arslan), '+13055550000');
  perform t_as(arslan);
  perform t_fails('no duplicate call', format('select public.dialer_claim_call(%s, ''202-555-0101'', ''new'')', l1), 'already has a call in progress');
  r := public.dialer_poll_context(l1);
  perform t_eq('poll: not done while ringing', (r ->> 'done')::boolean, false);
  lead := public.dialer_apply_call(l1, '{"callId":"call-1","callStatus":"Answered","dateTimeUtc":"2026-12-19T10:00:00Z","duration":"73"}');
  perform t_eq('apply: status', lead ->> 'status', 'Call Ended');
  perform t_eq('apply: result', lead ->> 'lastCallResult', 'Answered');
  perform t_eq('apply: duration', lead ->> 'callDuration', '73');
  perform t_eq('apply: call id', lead ->> 'callId', 'call-1');
  perform t_eq('poll: done after apply', (public.dialer_poll_context(l1) ->> 'done')::boolean, true);
  -- A completed call may be redialled by this agent while the same lead outcome is pending.
  r := public.dialer_claim_call(l1, '202-555-0101', 'new');
  perform t_eq('same lead can be redialed after hangup', r ->> 'to', '+12025550101');
  perform public.dialer_mark_call_started(l1, '+13055550000', 'call-2');
  perform t_su(); -- Read protected table as test owner.
  perform t_eq('attempts count the second number call', (select attempts from public.leads where seq = l1), 2);
  perform t_as(arslan);
  perform t_fails('second concurrent call is still blocked', format('select public.dialer_claim_call(%s, ''202-555-0101'', ''new'')', l1), 'already has a call in progress');
  lead := public.dialer_end_call(l1);
  perform t_eq('manual hang up clears in-progress status', lead ->> 'status', 'Call Ended');
  perform t_su();
end $t$;

-- ---- C: disposition + undo restores the PRE-CALL values
do $t$
declare
  arslan uuid := '00000000-0000-0000-0000-0000000000b1';
  r jsonb; u jsonb; l1 bigint;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  perform t_as(arslan);
  perform t_fails('bad outcome', format('select public.dialer_set_disposition(%s, ''Booking'')', l1), 'Unsupported lead outcome');
  -- Email is free-form CRM text now; directly verify that a non-email value is accepted.
  perform t_su();
  perform private.check_contact('nope', 'Bob');
  perform t_as(arslan);
  r := public.dialer_set_disposition(l1, 'Voicemail', 'bob@example.com', 'Bob', '{"2025550101":"green","junk":"red"}', 'left a message', 'new');
  perform t_eq('next lead is L2', r -> 'nextLead' ->> 'companyName', 'L2 owner only');
  perform t_eq('undo flag', (r ->> 'undoAvailable')::boolean, true);
  perform t_eq('colours cleaned', r -> 'phoneNumberColors', '{"+12025550101":"green"}'::jsonb);
  perform t_eq('remaining queue', (r ->> 'totalLeads')::int, 1);
  perform t_eq('undo shows in state', (public.dialer_get_state(0, 'new') ->> 'undoAvailable')::boolean, true);
  perform t_su();
  perform t_eq('saved status', (select lead_status from public.leads where seq = l1), 'Voicemail');
  perform t_eq('saved note', (select note from public.leads where seq = l1), 'left a message');
  perform t_as(arslan);

  u := public.dialer_undo();
  perform t_eq('undo: restored status is the pre-call blank', u ->> 'restoredStatus', '');
  perform t_eq('undo: email restored', u -> 'lead' ->> 'email', '');
  perform t_eq('undo: note restored', u -> 'lead' ->> 'notes', '');
  perform t_eq('undo: person restored', u -> 'lead' ->> 'personOnCall', '');
  perform t_eq('undo: colours restored', u -> 'lead' -> 'phoneNumberColors', '{}'::jsonb);
  perform t_eq('undo: row', (u ->> 'rowNumber')::bigint, l1);
  perform t_fails('undo slot is single-use', 'select public.dialer_undo()', 'no saved outcome');

  -- a corrected outcome after Undo still reverses to the same baseline
  perform public.dialer_set_disposition(l1, 'Wrong Number', '', '', '{}', null, 'new');
  u := public.dialer_undo();
  perform t_eq('undo after correction', u ->> 'restoredStatus', '');
  perform t_su();
end $t$;

-- ---- D: undo refuses when the lead changed afterwards
do $t$
declare arslan uuid := '00000000-0000-0000-0000-0000000000b1'; l1 bigint;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  perform t_as(arslan);
  perform public.dialer_set_disposition(l1, 'Voicemail 2', null, null, null, null, 'new');
  perform t_su();
  update public.leads set lead_status = 'Booking' where seq = l1;
  perform t_as(arslan);
  perform t_fails('undo guard', 'select public.dialer_undo()', 'changed after the last saved outcome');
  perform t_su();
  update public.leads set lead_status = '', last_call_result = '' where seq = l1;
  delete from public.undo_snapshots;
end $t$;

-- ---- E: description outcome, transcript merge, advance
do $t$
declare arslan uuid := '00000000-0000-0000-0000-0000000000b1'; l1 bigint; r jsonb;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  update public.leads set note = 'earlier note' where seq = l1;
  perform t_as(arslan);
  perform t_fails('outcome validated', format('select public.dialer_save_description(%s, ''Voicemail'', ''d'', ''t'', '''', '''')', l1), 'valid description outcome');
  perform t_fails('empty description', format('select public.dialer_save_description(%s, ''Booking'', '' '', ''t'', '''', '''')', l1), 'Description is empty');
  r := public.dialer_save_description(l1, 'Booking', 'CALL SUMMARY: booked', 'hello there', 'a@b.co', 'Ann', '{}', 'new');
  perform t_eq('description next lead', r -> 'nextLead' ->> 'companyName', 'L2 owner only');
  perform t_su();
  perform t_eq('status', (select lead_status from public.leads where seq = l1), 'Booking');
  perform t_eq('description stored', (select description from public.leads where seq = l1), 'CALL SUMMARY: booked');
  perform t_eq('transcript appended to earlier note', (select note from public.leads where seq = l1), E'earlier note\n\nCALL TRANSCRIPT:\nhello there');
  update public.leads set lead_status = '', last_call_result = '' where seq = l1;
  delete from public.undo_snapshots;

  perform t_as(arslan);
  r := public.dialer_advance(l1, 'x@y.co', 'Zed', '{"2025550101":"blue"}', 'skip note', true, true, 'new');
  perform t_eq('advance moved on', r -> 'currentLead' ->> 'companyName', 'L2 owner only');
  perform t_eq('advance flags', (r ->> 'contactSaved')::boolean and (r ->> 'noteSaved')::boolean, true);
  perform t_su();
  perform t_eq('advance saved contact', (select email from public.leads where seq = l1), 'x@y.co');
  perform t_eq('advance saved note', (select note from public.leads where seq = l1), 'skip note');
  perform t_eq('advance kept status blank', (select lead_status from public.leads where seq = l1), '');
end $t$;

-- ---- E2: manual Notes + Lead Status save without AI generation or queue advance
do $t$
declare arslan uuid := '00000000-0000-0000-0000-0000000000b1'; l1 bigint; r jsonb; u jsonb;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  update public.leads set lead_status = '', last_call_result = '', description = 'previous description',
    note = 'previous note', phone_colors = '{}' where seq = l1;
  delete from public.undo_snapshots;

  perform t_as(arslan);
  perform t_fails('manual outcome validates Lead Status',
    format('select public.dialer_save_manual_notes_and_outcome(%s, ''Voicemail'', ''note'', '''', '''', ''{}'')', l1),
    'valid Lead Status');
  r := public.dialer_save_manual_notes_and_outcome(
    l1, 'Booking', 'typed by agent, no AI summary', 'manual@example.com', 'Sam',
    '{"2025550101":"green"}'
  );
  perform t_eq('manual save success', (r ->> 'success')::boolean, true);
  perform t_eq('manual save stays on same lead', (r ->> 'rowNumber')::bigint, l1);
  perform t_eq('manual save does not advance', (r ->> 'advanced')::boolean, false);
  perform t_eq('manual save did not generate a description', (r ->> 'descriptionGenerated')::boolean, false);
  perform t_eq('manual save returns no nextLead', r ? 'nextLead', false);

  perform t_su();
  perform t_eq('manual status saved', (select lead_status from public.leads where seq = l1), 'Booking');
  perform t_eq('manual note saved', (select note from public.leads where seq = l1), 'typed by agent, no AI summary');
  perform t_eq('manual save leaves prior description untouched', (select description from public.leads where seq = l1), 'previous description');
  perform t_eq('manual email saved', (select email from public.leads where seq = l1), 'manual@example.com');
  perform t_as(arslan);
  u := public.dialer_undo();
  perform t_eq('manual save can be undone', u ->> 'restoredStatus', '');
  perform t_su();
  perform t_eq('undo restores previous manual note', (select note from public.leads where seq = l1), 'previous note');
  perform t_eq('undo restores previous description', (select description from public.leads where seq = l1), 'previous description');
end $t$;

-- ---- F: contact + note validation
do $t$
declare arslan uuid := '00000000-0000-0000-0000-0000000000b1'; l1 bigint; r jsonb;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';
  perform t_as(arslan);
  perform public.dialer_save_contact(l1, 'bad@', 'x'); -- free-form CRM email must be accepted
  perform t_fails('save_contact person length', format('select public.dialer_save_contact(%s, '''', %L)', l1, repeat('x', 251)), 'too long');
  perform t_fails('notes length', format('select public.dialer_save_notes(%s, %L)', l1, repeat('x', 45001)), 'Notes are too long');
  r := public.dialer_save_contact(l1, 'k@l.co', 'Kim', '{"+12025550101":"orange"}');
  perform t_eq('colour saved', r -> 'phoneNumberColors', '{"+12025550101":"orange"}'::jsonb);
  r := public.dialer_save_contact(l1, 'k@l.co', 'Kim', null);
  perform t_eq('null colours keep the saved ones', r -> 'phoneNumberColors', '{"+12025550101":"orange"}'::jsonb);
  r := public.dialer_save_contact(l1, 'k@l.co', 'Kim', '{}');
  perform t_eq('empty colours clear them', r -> 'phoneNumberColors', '{}'::jsonb);
  perform t_su();
end $t$;

-- ---- G: supervisor tab permissions + caller-ID assignments
do $t$
declare
  saif uuid := '00000000-0000-0000-0000-0000000000a1'; muq uuid := '00000000-0000-0000-0000-0000000000a2';
  arslan uuid := '00000000-0000-0000-0000-0000000000b1'; ali uuid := '00000000-0000-0000-0000-0000000000b2';
  o jsonb;
begin
  perform t_as(arslan);
  perform t_fails('agent cannot open supervisor data', 'select public.dialer_admin_overview()', 'Supervisor access');
  perform t_fails('agent cannot assign', format('select public.dialer_admin_set_assignments(%L, array[''+13055550000''])', arslan), 'Supervisor access');
  perform t_fails('unassigned number cannot be selected', 'select public.dialer_set_selected_caller(''+13055550001'')', 'not been assigned');
  perform t_su();

  perform t_as(muq);
  o := public.dialer_admin_overview();
  perform t_eq('overview lists everyone', jsonb_array_length(o -> 'users'), 4);
  perform t_eq('supervisor listed first', o -> 'users' -> 0 ->> 'username', 'muq');
  perform t_fails('invalid number rejected', format('select public.dialer_admin_set_assignments(%L, array[''12345''])', arslan), 'Invalid phone number');
  perform t_eq('assign 2 numbers',
    public.dialer_admin_set_assignments(arslan, array['(305) 555-0000', '+13055550001']) -> 'assigned', '["+13055550000", "+13055550001"]'::jsonb);
  perform t_fails('supervisor cannot edit admin', format('select public.dialer_admin_set_assignments(%L, array[''+13055550000''])', saif), 'Only an admin');
  perform t_su();

  perform t_as(arslan);
  perform t_eq('agent can pick an assigned number', public.dialer_set_selected_caller('305-555-0001'), '+13055550001');
  perform t_eq('whoami shows assignments', public.dialer_whoami() -> 'assigned', '["+13055550000", "+13055550001"]'::jsonb);
  perform t_fails('still cannot pick others', 'select public.dialer_set_selected_caller(''+13055559999'')', 'not been assigned');
  perform t_su();

  perform t_as(muq);
  perform public.dialer_admin_set_assignments(arslan, array['+13055550000']);   -- removes the selected one
  perform t_su();
  perform t_eq('selected caller reset when it is unassigned', (select selected_caller_id from public.profiles where id = arslan), null::text);
  perform t_as(muq);
  perform public.dialer_admin_set_assignments(ali, '{}', true);
  perform t_su();
  perform t_eq('all-numbers toggle', (select all_numbers from public.profiles where id = ali), true);

  perform t_as(saif);
  perform public.dialer_admin_set_assignments(muq, array['+13055550000'], false);
  perform t_su();
  perform t_eq('admin may edit a supervisor', (select all_numbers from public.profiles where id = muq), false);

  -- disabled users are locked out
  update public.profiles set enabled = false where id = ali;
  perform t_as(ali);
  perform t_fails('disabled user', 'select public.dialer_get_state(0, ''new'')', 'sign in');
  perform t_su();
  update public.profiles set enabled = true where id = ali;
end $t$;

-- ---- H: anon surface + sync trigger
do $t$
declare l1 bigint; u1 timestamptz; u2 timestamptz; u3 timestamptz;
begin
  perform set_config('request.jwt.claims', '', false); execute 'set role anon';
  perform t_eq('login picker is public', jsonb_array_length(public.dialer_login_profiles()), 4);
  perform t_fails('anon cannot read state', 'select public.dialer_get_state(0, ''new'')', 'permission denied');
  perform t_su();

  select seq, updated_at into l1, u1 from public.leads where company_name = 'L1 blank';
  perform pg_sleep(0.01);
  update public.leads set synced_at = clock_timestamp() where seq = l1;
  select updated_at into u2 from public.leads where seq = l1;
  perform t_eq('marking synced does not dirty the row', u2, u1);
end $t$;

-- ---- I: sync helpers are service-role only and keep mid-push edits dirty
do $t$
declare l1 bigint; id1 uuid; u timestamptz; n int;
begin
  select seq, id, updated_at into l1, id1, u from public.leads where company_name = 'L1 blank';
  perform t_as('00000000-0000-0000-0000-0000000000b1');
  perform t_fails('agents cannot read dirty leads', 'select * from public.sync_dirty_leads(10)', 'permission denied');
  perform t_su();
  perform public.sync_mark_synced(array[id1], array[u]);
  select count(*) into n from public.sync_dirty_leads(100) where id = id1;
  perform t_eq('synced lead is clean', n, 0);
  update public.leads set note = 'edited after push' where id = id1;
  select count(*) into n from public.sync_dirty_leads(100) where id = id1;
  perform t_eq('edit after push is dirty again', n, 1);
end $t$;



-- ---- I2: immediate agent push RPC is service-role-only and scoped to one tab.
do $t$
declare n integer;
begin
  perform t_as('00000000-0000-0000-0000-0000000000b1');
  perform t_fails('agents cannot call scoped dirty-lead RPC',
    'select * from public.sync_dirty_leads_for_tab(''Arslan'', 100)', 'permission denied');
  perform t_su();

  select count(*) into n
    from public.sync_dirty_leads_for_tab('Arslan', 100)
   where sheet_name <> 'Arslan';
  perform t_eq('scoped dirty-lead RPC never returns another tab', n, 0);
  select count(*) into n
    from public.sync_dirty_leads_for_tab('Arslan', 100)
   where sheet_name = 'Ali Zain';
  perform t_eq('scoped dirty-lead RPC excludes Ali Zain rows', n, 0);
end $t$;

-- ---- J: Sheet reconciliation archives stale rows without deleting history.
do $t$
declare
  id1 uuid;
  was_eligible boolean;
  n integer;
  status_value text;
  attempts_value integer;
  colors_value jsonb;
begin
  insert into public.leads (sheet_name, company_name, company_number, lead_status, industry, attempts, phone_colors, updated_at, synced_at)
  values ('ArchiveTest', 'Reconciliation lead', '202-555-0198', 'Voicemail 2', 'Keep me', 7,
          '{"+12025550198":"green"}'::jsonb, now(), now())
  returning id into id1;

  perform t_as('00000000-0000-0000-0000-0000000000b1');
  perform t_fails('agents cannot reconcile Sheet rows',
    'select public.sync_reconcile_sheet_leads(''ArchiveTest'', array[]::uuid[])', 'permission denied');
  perform t_su();

  perform public.sync_reconcile_sheet_leads('ArchiveTest', array[]::uuid[]);
  select archived_at is not null into was_eligible from public.leads where id = id1;
  perform t_eq('missing Sheet row archived, not deleted', was_eligible, true);
  select count(*) into n from public.leads where id = id1;
  perform t_eq('archived history remains in database', n, 1);
  select count(*) into n from public.sync_dirty_leads(100) where id = id1;
  perform t_eq('archived row is not pushed back to Sheet', n, 0);
  select private.eligible(l, 'voicemail') into was_eligible from public.leads l where l.id = id1;
  perform t_eq('archived voicemail is not counted in queue', was_eligible, false);

  -- A partial Sheet payload changes only the supplied field; absent columns stay intact.
  perform public.sync_reconcile_sheet_leads('ArchiveTest', array[id1]);
  update public.leads set synced_at = updated_at where id = id1;
  perform public.sync_import_sheet_updates(jsonb_build_array(jsonb_build_object(
    'id', id1, 'sheet_name', 'ArchiveTest', 'fields', jsonb_build_object('industry', 'Updated from Sheet')
  )));
  select lead_status, attempts, phone_colors into status_value, attempts_value, colors_value
    from public.leads where id = id1;
  perform t_eq('missing status column preserves status', status_value, 'Voicemail 2');
  perform t_eq('missing attempts column preserves attempts', attempts_value, 7);
  perform t_eq('missing colours column preserves colours', colors_value, '{"+12025550198":"green"}'::jsonb);
end $t$;

-- ---- E: contact and phone-colour saves are queued for Google Sheets backup
do $t$
declare
  arslan uuid := '00000000-0000-0000-0000-0000000000b1';
  l1 bigint;
  saved jsonb;
  v_updated timestamptz;
  v_synced timestamptz;
  v_colors jsonb;
begin
  select seq into l1 from public.leads where company_name = 'L1 blank';

  -- Put the row in a clean, already-backed-up state before saving a colour.
  update public.leads
     set updated_at = '2000-01-01T00:00:00Z'::timestamptz,
         synced_at = '2000-01-01T00:00:00Z'::timestamptz
   where seq = l1;

  perform t_as(arslan);
  saved := public.dialer_save_contact(
    l1,
    'bob@example.com',
    'Bob',
    '{"+12025550101":"blue"}'::jsonb
  );
  perform t_su();

  select updated_at, synced_at, phone_colors
    into v_updated, v_synced, v_colors
    from public.leads
   where seq = l1;

  perform t_eq('contact and colour save marks lead dirty for Sheet push', v_updated > v_synced, true);
  perform t_eq('contact and colour save stores selected Sheet colour', v_colors ->> '+12025550101', 'blue');
  perform t_eq('contact RPC returns saved colour', saved -> 'phoneNumberColors' ->> '+12025550101', 'blue');
end $t$;

-- ---- K: scheduled Sheets sync validates only the Vault cron token
DO $t$
begin
  perform t_su();
  perform t_eq('scheduler accepts the configured Vault token', public.sync_cron_authorized('unit-test-cron-secret'), true);
  perform t_eq('scheduler rejects an incorrect Vault token', public.sync_cron_authorized('not-the-cron-secret'), false);
end $t$;
