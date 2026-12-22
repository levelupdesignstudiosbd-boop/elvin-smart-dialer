-- Validate the scheduler's x-cron-secret against the existing Vault value.
-- Only the service role may call this function; the secret itself is never returned.
create or replace function public.sync_cron_authorized(p_token text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    p_token is not null
    and btrim(p_token) <> ''
    and p_token = (
      select decrypted_secret
        from vault.decrypted_secrets
       where name = 'elvin_sheets_sync_secret'
       limit 1
    ),
    false
  );
$$;

revoke all on function public.sync_cron_authorized(text) from public, anon, authenticated;
grant execute on function public.sync_cron_authorized(text) to service_role;
