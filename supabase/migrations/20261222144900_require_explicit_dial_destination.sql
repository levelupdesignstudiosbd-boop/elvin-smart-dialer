-- Preserve deterministic source order: Company Number, then Owner Number 1..N.
create or replace function private.phone_options(p_company text, p_owner text) returns jsonb
language sql immutable set search_path = '' as $$
  with raw as (
    select 0::bigint as ord, btrim(coalesce(p_company, '')) as n, 'Company Number' as label, 'Company' as type
    where btrim(coalesce(p_company, '')) <> ''
    union all
    select u.ord, u.phone, 'Owner Number ' || u.ord, 'Owner'
    from unnest(private.split_phones(p_owner)) with ordinality as u(phone, ord)
  ), keyed as (
    select *, private.norm_e164(n) as norm,
           coalesce(nullif(private.norm_e164(n), ''), lower(regexp_replace(n, '\s+', '', 'g'))) as k
    from raw
  ), dedup as (
    select distinct on (k) * from keyed order by k, ord
  )
  select coalesce(jsonb_agg(jsonb_build_object('number', n, 'label', label, 'type', type, 'normalized', norm) order by ord), '[]'::jsonb)
  from dedup
$$;

-- Email is optional CRM text; punctuation and slashes must not block Next/Save & Next.
create or replace function private.check_contact(p_email text, p_person text) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if length(coalesce(p_email, '')) > 320 then raise exception 'Email is too long.'; end if;
  if length(coalesce(p_person, '')) > 250 then raise exception 'Person On Call is too long.'; end if;
end $$;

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
  if nullif(btrim(p_destination), '') is null then
    raise exception 'Select a specific Company Number or Owner Number before dialing. No fallback phone number is allowed.';
  end if;
  dest := regexp_replace(btrim(p_destination), '\D', '', 'g');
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
