-- supabase/setup-team.sql works on a clean database, matches emails case-insensitively, and is safe to re-run.
delete from public.profiles; delete from auth.users;
insert into auth.users (id, email) values
  (gen_random_uuid(), 'muq@elvindialer.com'), (gen_random_uuid(), 'Arslan@ElvinDialer.com'), (gen_random_uuid(), 'someone-else@elvindialer.com');
\i ../../supabase/setup-team.sql
\i ../../supabase/setup-team.sql
do $t$
declare n int; r record;
begin
  select count(*) into n from public.profiles;
  perform t_eq('only people with accounts get profiles (and re-running adds no duplicates)', n, 2);
  select * into r from public.profiles where username = 'muq';
  perform t_eq('supervisor role', r.role::text, 'supervisor');
  perform t_eq('supervisor may use all numbers', r.all_numbers, true);
  perform t_eq('supervisor shares the Sheet1 list', r.sheet_name, 'Sheet1');
  perform t_eq('MightyCall key secret name matches the old script', r.mightycall_key_secret, 'MIGHTYCALL_USER_KEY_MUQ');
  select * into r from public.profiles where username = 'arslan';
  perform t_eq('agent starts with no numbers', r.all_numbers, false);
  perform t_eq('agent list tab', r.sheet_name, 'Arslan');
end $t$;
