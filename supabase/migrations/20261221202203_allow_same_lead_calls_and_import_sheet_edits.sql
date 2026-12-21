create or replace function public.dialer_claim_call(p_seq bigint, p_destination text, p_mode text default 'new') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p public.profiles := private.me();
  l public.leads;
  opts jsonb;
  opt jsonb;
  dest text;
  v_to text;
begin
  l := private.lead_for(p, p_seq);
  opts := private.phone_options(l.company_number, l.owner_number);
  dest := regexp_replace(coalesce(nullif(btrim(p_destination), ''), private.first_valid_phone(opts)), '\D', '', 'g');
  select o.value into opt
    from jsonb_array_elements(opts) as o(value)
   where regexp_replace(o.value ->> 'number', '\D', '', 'g') = dest
   limit 1;
  if opt is null then
    raise exception 'Choose one of the Company Number or Owner Number buttons before dialing.';
  end if;
  v_to := private.norm_e164(opt ->> 'number');
  if v_to = '' then
    raise exception 'Selected lead phone number is not a valid phone number. Use a complete number with country code, for example +13055551234.';
  end if;
  if private.is_dnc(l.do_not_call) then
    raise exception 'This lead is marked Do Not Call. No call was placed.';
  end if;
  -- A running call always blocks a second one. A completed call may be redialled
  -- only by the same agent while that lead's pending outcome session still exists.
  if lower(btrim(l.lead_status)) in ('call initiated', 'calling', 'in progress') then
    raise exception 'This lead already has a call in progress. No duplicate call was placed.';
  end if;
  if not private.queue_match(l.lead_status, p_mode)
     and not exists (
       select 1 from public.pending_calls pc
        where pc.user_id = p.id and pc.lead_id = l.id
     ) then
    raise exception 'This lead is no longer eligible for the selected % queue. Refresh before dialing.', private.mode_label(p_mode);
  end if;
  if l.dial_lock_until is not null and l.dial_lock_until > now() then
    raise exception 'Another dial request is being processed. Please wait and try again.';
  end if;
  update public.leads set dial_lock_until = now() + interval '30 seconds' where id = l.id;
  return jsonb_build_object('to', v_to, 'rowNumber', l.seq);
end $$;

create or replace function public.dialer_mark_call_started(p_seq bigint, p_from text, p_call_id text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p public.profiles := private.me();
  l public.leads;
begin
  l := private.lead_for(p, p_seq);
  delete from public.pending_calls where created_at < now() - interval '1 day';
  insert into public.pending_calls (user_id, lead_id, baseline)
  values (p.id, l.id, jsonb_build_object(
    'leadStatus', l.lead_status, 'lastCallResult', l.last_call_result, 'description', l.description,
    'email', l.email, 'personOnCall', l.person_on_call, 'note', l.note,
    'phoneNumberColors', private.clean_colors(l.phone_colors, private.phone_options(l.company_number, l.owner_number))))
  on conflict (user_id, lead_id) do nothing;
  update public.leads set attempts = attempts + 1, last_dialed = now(), last_call_result = '', call_duration = '',
    lead_status = 'Call Initiated', call_id = coalesce(p_call_id, ''), dial_lock_until = null
  where id = l.id;
  update public.profiles set selected_caller_id = p_from where id = p.id;
  return jsonb_build_object('rowNumber', l.seq);
end $$;

create or replace function public.dialer_end_call(p_seq bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p public.profiles := private.me();
  l public.leads;
begin
  l := private.lead_for(p, p_seq);
  if not exists (
    select 1 from public.pending_calls pc
     where pc.user_id = p.id and pc.lead_id = l.id
  ) then
    raise exception 'No active call session was found for this lead. Refresh before dialing again.';
  end if;
  update public.leads
     set lead_status = case
       when lower(btrim(lead_status)) in ('call initiated', 'calling', 'in progress') then 'Call Ended'
       else lead_status
     end
   where id = l.id
   returning * into l;
  return private.lead_json(l);
end $$;

create function public.sync_import_sheet_updates(p_rows jsonb) returns integer
language plpgsql set search_path = '' as $$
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
      attempts = coalesce(nullif(fields ->> 'attempts', '')::integer, 0),
      last_dialed = nullif(fields ->> 'last_dialed', '')::timestamptz,
      last_call_result = coalesce(fields ->> 'last_call_result', l.last_call_result),
      call_duration = coalesce(fields ->> 'call_duration', l.call_duration),
      next_follow_up = coalesce(fields ->> 'next_follow_up', l.next_follow_up),
      do_not_call = coalesce(fields ->> 'do_not_call', l.do_not_call),
      call_id = coalesce(fields ->> 'call_id', l.call_id),
      phone_colors = case
        when jsonb_typeof(fields -> 'phone_colors') = 'object' then fields -> 'phone_colors'
        else '{}'::jsonb
      end,
      updated_at = now(),
      synced_at = now()
    where l.id = (item ->> 'id')::uuid
      and l.sheet_name = item ->> 'sheet_name'
      and l.synced_at is not null
      and l.updated_at <= l.synced_at;
    get diagnostics changed = row_count;
    total := total + changed;
  end loop;
  return total;
end $$;

revoke all on function public.dialer_end_call(bigint) from public, anon;
grant execute on function public.dialer_end_call(bigint) to authenticated, service_role;
revoke all on function public.sync_import_sheet_updates(jsonb) from public, anon, authenticated;
grant execute on function public.sync_import_sheet_updates(jsonb) to service_role;
