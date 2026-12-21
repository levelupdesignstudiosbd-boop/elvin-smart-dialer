-- SET UP THE TEAM (no coding needed)
-- 1) In Supabase open  Authentication > Users > Add user > Create new user  and add each person with
--      email:    <username>@<your domain>      e.g.  muq@elvindialer.com
--      password: one you choose                (tick "Auto Confirm User")
--    Usernames: saif, muq, arslan, alizain, mahnoor.   (The email is only a login name; nothing is ever sent to it.)
-- 2) Change the domain on the line marked EDIT to the same domain, paste this whole file into
--    SQL Editor and press Run. It is safe to run again. The table at the bottom shows who is ready.

do $$
declare
  dom constant text := 'elvindialer.com';   -- EDIT: the domain you used in the emails above
begin
  insert into public.profiles (id, username, full_name, role, role_label, sheet_name, all_numbers, mightycall_key_secret)
  select u.id, t.username, t.full_name, t.role::public.app_role, t.role_label, t.sheet_name,
         t.role <> 'agent', 'MIGHTYCALL_USER_KEY_' || upper(t.username)
  from (values
    ('saif',    'Saif',          'admin',      'CEO / Admin',          'Sheet1'),
    ('muq',     'Muq Adam',      'supervisor', 'Manager / Supervisor', 'Sheet1'),
    ('arslan',  'Arslan Ashraf', 'agent',      'Dialing Agent',        'Arslan'),
    ('alizain', 'Ali Zain',      'agent',      'Dialing Agent',        'Ali Zain'),
    ('mahnoor', 'Mahnoor Wajid', 'agent',      'Dialing Agent',        'Mahnoor')
  ) as t(username, full_name, role, role_label, sheet_name)
  join auth.users u on lower(u.email) = t.username || '@' || lower(dom)
  on conflict do nothing;
end $$;

select t.username, t.full_name,
       case when p.id is null then 'MISSING: create this person under Authentication > Users, then Run again' else 'ready' end as status
from (values ('saif', 'Saif'), ('muq', 'Muq Adam'), ('arslan', 'Arslan Ashraf'), ('alizain', 'Ali Zain'), ('mahnoor', 'Mahnoor Wajid')) as t(username, full_name)
left join public.profiles p on p.username = t.username
order by t.username;

-- TO ADD SOMEONE LATER: create them under Authentication > Users first, then run (edit the quoted values):
--   insert into public.profiles (id, username, full_name, role, role_label, sheet_name, mightycall_key_secret)
--   select id, 'newname', 'Full Name', 'agent', 'Dialing Agent', 'Their Sheet Tab', 'MIGHTYCALL_USER_KEY_NEWNAME'
--   from auth.users where lower(email) = 'newname@elvindialer.com';
-- (role can be agent, supervisor or admin. The tab name must match a tab in your Google Sheet exactly.)
