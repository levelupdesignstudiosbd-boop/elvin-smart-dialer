create or replace function public.sync_import_sheet_updates(p_rows jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  fields jsonb;
  changed integer;
  total integer := 0;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Sheet import updates must be a JSON array.';
  end if;

  for item in select value from jsonb_array_elements(p_rows) as rows(value) loop
    fields := item -> 'fields';
    if fields is null or jsonb_typeof(fields) <> 'object' then
      raise exception 'A Sheet update is missing its fields object.';
    end if;

    update public.leads l set
      company_name = coalesce(fields ->> 'company_name', l.company_name),
      industry = coalesce(fields ->> 'industry', l.industry),
      location = coalesce(fields ->> 'location', l.location),
      website = coalesce(fields ->> 'website', l.website),
      linkedin_url = coalesce(fields ->> 'linkedin_url', l.linkedin_url),
      company_number = coalesce(fields ->> 'company_number', l.company_number),
      owner_number = coalesce(fields ->> 'owner_number', l.owner_number),
      contact_name = coalesce(fields ->> 'contact_name', l.contact_name),
      email = coalesce(fields ->> 'email', l.email),
      lead_status = coalesce(fields ->> 'lead_status', l.lead_status),
      person_on_call = coalesce(fields ->> 'person_on_call', l.person_on_call),
      description = coalesce(fields ->> 'description', l.description),
      note = coalesce(fields ->> 'note', l.note),
      attempts = case when fields ? 'attempts'
        then coalesce(nullif(fields ->> 'attempts', '')::integer, 0) else l.attempts end,
      last_dialed = case when fields ? 'last_dialed'
        then nullif(fields ->> 'last_dialed', '')::timestamptz else l.last_dialed end,
      last_call_result = coalesce(fields ->> 'last_call_result', l.last_call_result),
      call_duration = coalesce(fields ->> 'call_duration', l.call_duration),
      next_follow_up = coalesce(fields ->> 'next_follow_up', l.next_follow_up),
      do_not_call = coalesce(fields ->> 'do_not_call', l.do_not_call),
      call_id = coalesce(fields ->> 'call_id', l.call_id),
      phone_colors = case
        when jsonb_typeof(fields -> 'phone_colors') = 'object' then fields -> 'phone_colors'
        when fields ? 'phone_colors' then '{}'::jsonb
        else l.phone_colors
      end,
      updated_at = now(), synced_at = now()
    where l.id = (item ->> 'id')::uuid
      and l.sheet_name = item ->> 'sheet_name'
      and l.synced_at is not null
      and l.updated_at <= l.synced_at;

    get diagnostics changed = row_count;
    total := total + changed;
  end loop;
  return total;
end
$$;

revoke all on function public.sync_import_sheet_updates(jsonb) from public, anon, authenticated;
grant execute on function public.sync_import_sheet_updates(jsonb) to service_role;

do $$
declare v_job_id bigint;
begin
  if to_regnamespace('cron') is not null then
    select jobid into v_job_id from cron.job where jobname = 'elvin-sheets-import' order by jobid limit 1;
    if v_job_id is not null then perform cron.alter_job(job_id := v_job_id, schedule := '5 seconds'); end if;
  end if;
end
$$;
