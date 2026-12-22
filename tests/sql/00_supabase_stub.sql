-- Minimal stand-ins for what Supabase provides, so the migration can be tested on plain Postgres.
do $$ begin  -- roles are cluster-wide, so tolerate reruns
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema auth;

-- Minimal Vault fixture for the Sheets cron-auth migration test.
create schema if not exists vault;
create table if not exists vault.decrypted_secrets (
  name text primary key,
  decrypted_secret text not null
);
insert into vault.decrypted_secrets (name, decrypted_secret)
values ('elvin_sheets_sync_secret', 'unit-test-cron-secret')
on conflict (name) do update set decrypted_secret = excluded.decrypted_secret;
create table auth.users (id uuid primary key default gen_random_uuid(), email text);
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                  nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
