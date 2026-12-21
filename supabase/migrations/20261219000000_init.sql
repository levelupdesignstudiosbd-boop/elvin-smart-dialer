-- Elvin Smart Dialer: schema, queue logic, RPCs.
-- Ports the former Apps Script (Code.gs) rules 1:1. Clients never touch tables:
-- every table is RLS-locked and reached only through the SECURITY DEFINER dialer_* RPCs below,
-- which always scope to the signed-in user's profile (auth.uid()).

create schema if not exists private;
revoke all on schema private from public;

create type public.app_role as enum ('admin', 'supervisor', 'agent');

-- ---------------------------------------------------------------- tables

create table public.profiles (
  id                    uuid primary key references auth.users (id) on delete cascade,
  username              text not null unique check (username ~ '^[a-z0-9_]{2,32}$'),
  full_name             text not null,
  role                  public.app_role not null default 'agent',
  role_label            text not null default 'Dialing Agent',
  sheet_name            text not null,           -- the lead list (Google Sheet tab) this user dials
  enabled               boolean not null default true,
  all_numbers           boolean not null default false,  -- true = may use every MightyCall business number
  selected_caller_id    text,
  mightycall_key_secret text,                    -- NAME of the edge-function secret holding this user's MightyCall user key
  created_at            timestamptz not null default now()
);

-- Supervisor-managed: which MightyCall business numbers (caller IDs) an agent may dial FROM.
create table public.caller_assignments (
  user_id     uuid not null references public.profiles (id) on delete cascade,
  phone       text not null check (phone ~ '^\+[1-9]\d{6,14}$'),
  assigned_by uuid references public.profiles (id) on delete set null,
  assigned_at timestamptz not null default now(),
  primary key (user_id, phone)
);

create table public.leads (
  id               uuid primary key default gen_random_uuid(),
  seq              bigint generated always as identity unique,   -- the dashboard's "rowNumber"
  sheet_name       text not null,
  company_name     text not null default '',
  industry         text not null default '',
  location         text not null default '',
  website          text not null default '',
  linkedin_url     text not null default '',
  company_number   text not null default '',
  owner_number     text not null default '',
  contact_name     text not null default '',
  email            text not null default '',
  lead_status      text not null default '',
  person_on_call   text not null default '',
  description      text not null default '',
  note             text not null default '',
  attempts         integer not null default 0,
  last_dialed      timestamptz,
  last_call_result text not null default '',
  call_duration    text not null default '',
  next_follow_up   text not null default '',
  do_not_call      text not null default '',
  call_id          text not null default '',
  phone_colors     jsonb not null default '{}'::jsonb,
  dial_lock_until  timestamptz,                                  -- double-dial guard; expires by itself
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  synced_at        timestamptz                                   -- last value of updated_at mirrored to Google Sheets
);
create index leads_sheet_seq_idx on public.leads (sheet_name, seq);

create table public.undo_snapshots (
  user_id            uuid not null references public.profiles (id) on delete cascade,
  sheet_name         text not null,
  lead_id            uuid not null references public.leads (id) on delete cascade,
  saved_at           timestamptz not null default now(),
  action             text not null,
  before_status      text not null default '',
  before_last_result text not null default '',
  before_description text not null default '',
  before_email       text not null default '',
  before_person      text not null default '',
  before_colors      jsonb not null default '{}'::jsonb,
  before_note        text not null default '',
  after_status       text not null default '',
  after_last_result  text not null default '',
  primary key (user_id, sheet_name)
);

-- Pre-call values, so Undo can reverse edits made during a call, not just the status.
create table public.pending_calls (
  user_id    uuid not null references public.profiles (id) on delete cascade,
  lead_id    uuid not null references public.leads (id) on delete cascade,
  baseline   jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, lead_id)
);

create table public.call_events (
  id                 bigint generated always as identity primary key,
  received_at        timestamptz not null default now(),
  event_id           text, call_id text, event_ts text, event_type text,
  from_number        text, to_number text, extension text, call_duration text,
  system_disposition text, agent_disposition text,
  synced_at          timestamptz
);

create table public.sync_runs (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('import', 'push')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  summary     jsonb not null default '{}'::jsonb,
  error       text
);

alter table public.profiles          enable row level security;
alter table public.caller_assignments enable row level security;
alter table public.leads             enable row level security;
alter table public.undo_snapshots    enable row level security;
alter table public.pending_calls     enable row level security;
alter table public.call_events       enable row level security;
alter table public.sync_runs         enable row level security;
-- No policies on purpose: anon/authenticated reach data only via the RPCs. service_role bypasses RLS.
revoke all on all tables in schema public from anon, authenticated;

create function private.touch_lead() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- Marking a row as synced must not make it dirty again.
  if (to_jsonb(new) - 'synced_at' - 'updated_at') is distinct from (to_jsonb(old) - 'synced_at' - 'updated_at') then
    new.updated_at := now();
  end if;
  return new;
end $$;
create trigger leads_touch before update on public.leads
  for each row execute function private.touch_lead();

-- ---------------------------------------------------------------- pure helpers

-- E.164 normalisation. Mirrors normalizeE164 in supabase/functions/_shared/phone.js (tests keep them identical).
create function private.norm_e164(p text) returns text
language plpgsql immutable set search_path = '' as $$
declare
  raw text := btrim(coalesce(p, ''));
  digits text;
  n text;
begin
  if raw = '' then return ''; end if;
  digits := regexp_replace(raw, '\D', '', 'g');
  if left(raw, 1) = '+' then n := '+' || digits;
  elsif left(digits, 2) = '00' then n := '+' || substr(digits, 3);
  elsif length(digits) = 10 then n := '+1' || digits;
  elsif length(digits) = 11 and left(digits, 1) = '1' then n := '+' || digits;
  else return '';
  end if;
  return case when n ~ '^\+[1-9]\d{6,14}$' then n else '' end;
end $$;

create function private.split_phones(p text) returns text[]
language sql immutable set search_path = '' as $$
  select coalesce(array_agg(t order by ord), '{}')
  from (select btrim(x) as t, ord
        from unnest(regexp_split_to_array(coalesce(p, ''), E'[,;|/\\n]+')) with ordinality as s(x, ord)) q
  where t <> ''
$$;

-- [{number,label,type,normalized}] : company number first, then owner numbers, de-duplicated.
create function private.phone_options(p_company text, p_owner text) returns jsonb
language sql immutable set search_path = '' as $$
  with raw as (
    select 0 as ord, btrim(coalesce(p_company, '')) as n, 'Company Number' as label, 'Company' as type
    where btrim(coalesce(p_company, '')) <> ''
    union all
    select o.i::int, o.t, 'Owner Number ' || o.i, 'Owner'
    from (select t, row_number() over () as i from unnest(private.split_phones(p_owner)) as u(t)) o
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

create function private.first_valid_phone(p_opts jsonb) returns text
language sql immutable set search_path = '' as $$
  select coalesce((select o.value ->> 'number'
                   from jsonb_array_elements(p_opts) with ordinality as o(value, i)
                   where o.value ->> 'normalized' <> '' order by o.i limit 1), '')
$$;

-- Keep only colours for numbers the lead really has, from the four allowed names.
create function private.clean_colors(p_incoming jsonb, p_opts jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  with valid as (
    select coalesce(nullif(o.value ->> 'normalized', ''), btrim(o.value ->> 'number')) as k
    from jsonb_array_elements(p_opts) as o(value)
  )
  select coalesce(jsonb_object_agg(c.k, c.col), '{}'::jsonb)
  from (
    select coalesce(nullif(private.norm_e164(e.key), ''), btrim(e.key)) as k, lower(btrim(e.value)) as col
    from jsonb_each_text(case when jsonb_typeof(p_incoming) = 'object' then p_incoming else '{}'::jsonb end) as e
  ) c
  where c.col in ('orange', 'green', 'red', 'blue') and c.k in (select k from valid)
$$;

create function private.norm_mode(p text) returns text
language sql immutable set search_path = '' as $$
  select case when lower(btrim(coalesce(p, 'new'))) = 'voicemail' then 'voicemail' else 'new' end
$$;

create function private.mode_label(p text) returns text
language sql immutable set search_path = '' as $$
  select case when private.norm_mode(p) = 'voicemail' then 'Voicemail Dialing' else 'New Dialing' end
$$;

-- New Dialing = blank Lead Status only. Voicemail Dialing = any "Voicemail / Voice Mail / Voice-mail 2..." status.
create function private.queue_match(p_status text, p_mode text) returns boolean
language sql immutable set search_path = '' as $$
  select case when private.norm_mode(p_mode) = 'voicemail'
              then coalesce(p_status, '') ~* 'voice[\s_-]*mail'
              else coalesce(p_status, '') ~ '^\s*$' end
$$;

create function private.is_dnc(p text) returns boolean
language sql immutable set search_path = '' as $$
  select lower(btrim(coalesce(p, ''))) in ('true', 'yes', 'y', '1', 'dnc', 'do not call')
$$;

create function private.eligible(l public.leads, p_mode text) returns boolean
language sql immutable set search_path = '' as $$
  select private.queue_match(l.lead_status, p_mode)
     and not private.is_dnc(l.do_not_call)
     and (private.norm_e164(l.company_number) <> ''
          or exists (select 1 from unnest(private.split_phones(l.owner_number)) as p(n) where private.norm_e164(p.n) <> ''))
$$;

create function private.valid_email(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'
$$;

-- The exact lead shape the dashboard renders.
create function private.lead_json(l public.leads) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'rowNumber', l.seq,
    'companyName', l.company_name, 'industry', l.industry, 'city', l.location, 'location', l.location,
    'website', l.website, 'linkedinUrl', l.linkedin_url,
    'companyNumber', l.company_number, 'ownerNumber', l.owner_number,
    'phoneOptions', po.opts,
    'phoneNumber', private.first_valid_phone(po.opts),
    'phoneNumberColors', private.clean_colors(l.phone_colors, po.opts),
    'contactName', l.contact_name, 'email', l.email, 'status', l.lead_status,
    'personOnCall', l.person_on_call, 'description', l.description, 'notes', l.note,
    'attempts', l.attempts::text,
    'lastDialed', coalesce(to_char(l.last_dialed at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''),
    'lastCallResult', l.last_call_result, 'callDuration', l.call_duration,
    'nextFollowUp', l.next_follow_up, 'doNotCall', l.do_not_call, 'callId', l.call_id)
  from (select private.phone_options(l.company_number, l.owner_number) as opts) po
$$;

-- ---------------------------------------------------------------- session + state

create function private.me() returns public.profiles
language plpgsql stable security definer set search_path = '' as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = auth.uid() and enabled;
  if p.id is null then
    raise exception 'Please sign in to the Smart Dialer first.' using errcode = '28000';
  end if;
  return p;
end $$;

create function private.require_supervisor() returns public.profiles
language plpgsql stable security definer set search_path = '' as $$
declare p public.profiles := private.me();
begin
  if p.role not in ('admin', 'supervisor') then
    raise exception 'Supervisor access is required for this action.' using errcode = '42501';
  end if;
  return p;
end $$;

-- Counters, the active lead and an 8-lead preview. The queue is circular: rows after p_after first, then wrap.
create function private.state_json(p public.profiles, p_after bigint, p_mode text) returns jsonb
language sql stable security definer set search_path = '' as $$
  with a as (select private.norm_mode(p_mode) as mode, greatest(0, coalesce(p_after, 0)) as after),
  e as materialized (
    select l.seq, (l.attempts > 0 or l.last_dialed is not null) as was_dialed
    from public.leads l, a
    where l.sheet_name = p.sheet_name and private.eligible(l, a.mode)
  ),
  c as (select count(*) filter (where was_dialed) as d, count(*) filter (where not was_dialed) as r from e),
  o as (select e.seq, row_number() over (order by (e.seq <= a.after), e.seq) as rn from e, a),
  pv as (select o.rn, l from o join public.leads l on l.seq = o.seq where o.rn <= 8)
  select jsonb_build_object(
    'success', true, 'queueMode', a.mode, 'queueModeLabel', private.mode_label(a.mode),
    'sheetName', p.sheet_name, 'totalLeads', c.d + c.r, 'dialed', c.d, 'remaining', c.r,
    'currentLead', (select private.lead_json(pv.l) from pv where pv.rn = 1),
    'leads', (select coalesce(jsonb_agg(jsonb_build_object(
                'rowNumber', (pv.l).seq, 'companyName', (pv.l).company_name, 'contactName', (pv.l).contact_name,
                'phoneNumber', private.first_valid_phone(private.phone_options((pv.l).company_number, (pv.l).owner_number)),
                'status', (pv.l).lead_status) order by pv.rn), '[]'::jsonb) from pv),
    'userName', p.full_name)
  from a, c
$$;

-- ---------------------------------------------------------------- write helpers

create function private.lead_for(p public.profiles, p_seq bigint) returns public.leads
language plpgsql security definer set search_path = '' as $$
declare l public.leads;
begin
  select * into l from public.leads where seq = p_seq and sheet_name = p.sheet_name for update;
  if l.id is null then raise exception 'Invalid lead row: %', p_seq; end if;
  return l;
end $$;

create function private.check_contact(p_email text, p_person text) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if length(p_email) > 320 then raise exception 'Email is too long.'; end if;
  if p_email <> '' and not private.valid_email(p_email) then
    raise exception 'Please enter a valid email address or leave it blank.';
  end if;
  if length(p_person) > 250 then raise exception 'Person On Call is too long.'; end if;
end $$;

create function private.check_note(p text) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if length(p) > 45000 then raise exception 'Notes are too long. Keep them under 45,000 characters.'; end if;
end $$;

-- One undo slot per user+tab. Uses the pre-call baseline when a call was placed, so edits made during
-- the call are reversed too.
create function private.save_undo(p public.profiles, l public.leads, p_action text, p_after_status text, p_after_last text)
returns void language plpgsql security definer set search_path = '' as $$
declare b jsonb;
begin
  select baseline into b from public.pending_calls where user_id = p.id and lead_id = l.id;
  b := coalesce(b, '{}'::jsonb);
  insert into public.undo_snapshots as u
    (user_id, sheet_name, lead_id, saved_at, action, before_status, before_last_result, before_description,
     before_email, before_person, before_colors, before_note, after_status, after_last_result)
  values
    (p.id, p.sheet_name, l.id, now(), p_action,
     case when b ? 'leadStatus' then b ->> 'leadStatus' else l.lead_status end,
     case when b ? 'lastCallResult' then b ->> 'lastCallResult' else l.last_call_result end,
     case when b ? 'description' then b ->> 'description' else l.description end,
     case when b ? 'email' then b ->> 'email' else l.email end,
     case when b ? 'personOnCall' then b ->> 'personOnCall' else l.person_on_call end,
     case when b ? 'phoneNumberColors' then b -> 'phoneNumberColors' else l.phone_colors end,
     case when b ? 'note' then b ->> 'note' else l.note end,
     p_after_status, p_after_last)
  on conflict (user_id, sheet_name) do update set
    lead_id = excluded.lead_id, saved_at = excluded.saved_at, action = excluded.action,
    before_status = excluded.before_status, before_last_result = excluded.before_last_result,
    before_description = excluded.before_description, before_email = excluded.before_email,
    before_person = excluded.before_person, before_colors = excluded.before_colors,
    before_note = excluded.before_note, after_status = excluded.after_status,
    after_last_result = excluded.after_last_result;
end $$;

-- Shared tail of every "save and move on" RPC.
create function private.advance_json(p public.profiles, p_seq bigint, p_mode text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select s - 'currentLead' - 'sheetName' - 'userName' - 'queueModeLabel' || jsonb_build_object('nextLead', s -> 'currentLead', 'currentLead', s -> 'currentLead')
  from (select private.state_json(p, p_seq, p_mode) as s) q
$$;

-- ---------------------------------------------------------------- public RPCs (client + edge function)

create function public.dialer_login_profiles() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('username', username, 'name', full_name, 'roleLabel', role_label)
         order by (role = 'supervisor') desc, (role = 'admin') desc, full_name), '[]'::jsonb)
  from public.profiles where enabled
$$;

create function public.dialer_whoami() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare p public.profiles := private.me();
begin
  return jsonb_build_object(
    'id', p.id, 'username', p.username, 'name', p.full_name, 'role', p.role, 'roleLabel', p.role_label,
    'sheetName', p.sheet_name, 'allNumbers', p.all_numbers, 'selectedCallerId', coalesce(p.selected_caller_id, ''),
    'assigned', (select coalesce(jsonb_agg(a.phone order by a.phone), '[]'::jsonb)
                 from public.caller_assignments a where a.user_id = p.id));
end $$;

create function public.dialer_get_state(p_after bigint default 0, p_mode text default 'new') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare p public.profiles := private.me();
begin
  return private.state_json(p, p_after, p_mode) || jsonb_build_object(
    'undoAvailable', exists (select 1 from public.undo_snapshots u where u.user_id = p.id and u.sheet_name = p.sheet_name));
end $$;

create function public.dialer_get_lead(p_seq bigint, p_mode text default 'new') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads;
begin
  l := private.lead_for(p, p_seq);
  if not private.eligible(l, p_mode) then
    raise exception 'This lead is not in the selected % queue. Refresh the queue.', private.mode_label(p_mode);
  end if;
  return private.lead_json(l);
end $$;

create function public.dialer_save_notes(p_seq bigint, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads; v text := btrim(coalesce(p_note, ''));
begin
  l := private.lead_for(p, p_seq);
  perform private.check_note(v);
  update public.leads set note = v where id = l.id;
  return jsonb_build_object('success', true, 'message', 'Note saved.');
end $$;

-- p_colors null = keep the saved colours; {} = clear them.
create function public.dialer_save_contact(p_seq bigint, p_email text, p_person text, p_colors jsonb default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads;
        v_email text := btrim(coalesce(p_email, '')); v_person text := btrim(coalesce(p_person, ''));
begin
  l := private.lead_for(p, p_seq);
  perform private.check_contact(v_email, v_person);
  update public.leads set email = v_email, person_on_call = v_person,
    phone_colors = case when p_colors is null then phone_colors
                        else private.clean_colors(p_colors, private.phone_options(company_number, owner_number)) end
  where id = l.id returning * into l;
  return jsonb_build_object('success', true, 'email', l.email, 'personOnCall', l.person_on_call,
    'phoneNumberColors', private.clean_colors(l.phone_colors, private.phone_options(l.company_number, l.owner_number)),
    'message', 'Email, Person On Call, and phone number colours saved.');
end $$;

create function public.dialer_set_disposition(
  p_seq bigint, p_disposition text, p_email text default null, p_person text default null,
  p_colors jsonb default null, p_note text default null, p_mode text default 'new') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads; v_email text; v_person text; v_note text;
begin
  if p_disposition not in ('Voicemail', 'Voicemail 2', 'Voicemail 3', 'Wrong Number') then
    raise exception 'Unsupported lead outcome: %', p_disposition;
  end if;
  l := private.lead_for(p, p_seq);
  v_email := btrim(coalesce(p_email, l.email));
  v_person := btrim(coalesce(p_person, l.person_on_call));
  v_note := btrim(p_note);
  perform private.check_contact(v_email, v_person);
  perform private.check_note(v_note);
  perform private.save_undo(p, l, p_disposition, p_disposition, p_disposition);
  update public.leads set email = v_email, lead_status = p_disposition, person_on_call = v_person,
    last_call_result = p_disposition, note = coalesce(v_note, note),
    phone_colors = private.clean_colors(coalesce(p_colors, '{}'::jsonb), private.phone_options(company_number, owner_number))
  where id = l.id returning * into l;
  delete from public.pending_calls where user_id = p.id and lead_id = l.id;
  return private.advance_json(p, p_seq, p_mode) || jsonb_build_object(
    'message', p_disposition || ' and lead details saved.', 'rowNumber', p_seq,
    'email', l.email, 'personOnCall', l.person_on_call,
    'phoneNumberColors', private.lead_json(l) -> 'phoneNumberColors', 'undoAvailable', true);
end $$;

create function public.dialer_advance(
  p_seq bigint, p_email text, p_person text, p_colors jsonb, p_note text,
  p_save_contact boolean, p_save_note boolean, p_mode text default 'new') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads;
        v_email text := btrim(coalesce(p_email, '')); v_person text := btrim(coalesce(p_person, ''));
        v_note text := btrim(coalesce(p_note, ''));
begin
  l := private.lead_for(p, p_seq);
  if p_save_contact then
    perform private.check_contact(v_email, v_person);
    update public.leads set email = v_email, person_on_call = v_person,
      phone_colors = private.clean_colors(coalesce(p_colors, '{}'::jsonb), private.phone_options(company_number, owner_number))
    where id = l.id;
  end if;
  if p_save_note then
    perform private.check_note(v_note);
    update public.leads set note = v_note where id = l.id;
  end if;
  return private.advance_json(p, p_seq, p_mode) || jsonb_build_object(
    'contactSaved', coalesce(p_save_contact, false), 'noteSaved', coalesce(p_save_note, false), 'message', 'Next lead loaded.');
end $$;

create function public.dialer_save_description(
  p_seq bigint, p_outcome text, p_description text, p_transcript text, p_email text, p_person text,
  p_colors jsonb default null, p_mode text default 'new') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads;
        v_desc text := btrim(coalesce(p_description, '')); v_tr text := btrim(coalesce(p_transcript, ''));
        v_email text := btrim(coalesce(p_email, '')); v_person text := btrim(coalesce(p_person, ''));
        v_prev text; v_note text;
begin
  if p_outcome not in ('Send Email 1', 'Send Email 2', 'Send Email 3', 'Booking', 'Not Interested') then
    raise exception 'Choose a valid description outcome before saving.';
  end if;
  if v_desc = '' then raise exception 'The generated Description is empty.'; end if;
  if length(v_desc) > 20000 then raise exception 'Description is too long to save.'; end if;
  if length(v_tr) > 45000 then raise exception 'Transcript is too long to save.'; end if;
  l := private.lead_for(p, p_seq);
  if v_tr <> '' then
    v_prev := btrim(l.note);
    v_note := case when v_prev <> '' and v_prev <> v_tr then v_prev || E'\n\nCALL TRANSCRIPT:\n' || v_tr else v_tr end;
    if length(v_note) > 45000 then raise exception 'Existing Note plus transcript is too long to save.'; end if;
  end if;
  perform private.check_contact(v_email, v_person);
  perform private.save_undo(p, l, p_outcome, p_outcome, p_outcome);
  update public.leads set email = v_email, lead_status = p_outcome, person_on_call = v_person, description = v_desc,
    last_call_result = p_outcome, note = coalesce(v_note, note),
    phone_colors = case when p_colors is null then phone_colors
                        else private.clean_colors(p_colors, private.phone_options(company_number, owner_number)) end
  where id = l.id returning * into l;
  delete from public.pending_calls where user_id = p.id and lead_id = l.id;
  return private.advance_json(p, p_seq, p_mode) || jsonb_build_object(
    'rowNumber', p_seq, 'outcome', p_outcome, 'phoneNumberColors', private.lead_json(l) -> 'phoneNumberColors',
    'undoAvailable', true,
    'message', 'Description, transcript, contact details, phone colours, and Lead Status saved.');
end $$;

create function public.dialer_undo() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); u public.undo_snapshots; l public.leads;
begin
  select * into u from public.undo_snapshots where user_id = p.id and sheet_name = p.sheet_name;
  if u.user_id is null then raise exception 'There is no saved outcome available to undo.'; end if;
  select * into l from public.leads where id = u.lead_id and sheet_name = p.sheet_name for update;
  if l.id is null then raise exception 'The lead for the last saved outcome no longer exists.'; end if;
  if btrim(l.lead_status) <> btrim(u.after_status) or btrim(l.last_call_result) <> btrim(u.after_last_result) then
    raise exception 'This lead was changed after the last saved outcome. Refresh the dashboard first; the Undo was not applied.';
  end if;
  update public.leads set lead_status = u.before_status, last_call_result = u.before_last_result,
    description = u.before_description, email = u.before_email, person_on_call = u.before_person,
    phone_colors = u.before_colors, note = u.before_note
  where id = l.id returning * into l;
  delete from public.undo_snapshots where user_id = p.id and sheet_name = p.sheet_name;
  -- The restored values are the baseline for the corrected outcome save.
  insert into public.pending_calls (user_id, lead_id, baseline) values (p.id, l.id, jsonb_build_object(
    'leadStatus', l.lead_status, 'lastCallResult', l.last_call_result, 'description', l.description,
    'email', l.email, 'personOnCall', l.person_on_call, 'note', l.note, 'phoneNumberColors', l.phone_colors))
  on conflict (user_id, lead_id) do update set baseline = excluded.baseline, created_at = now();
  return jsonb_build_object('success', true, 'action', u.action, 'rowNumber', l.seq, 'companyName', l.company_name,
    'restoredStatus', u.before_status, 'lead', private.lead_json(l),
    'message', 'Last saved action undone. The previous Lead Status has been restored.');
end $$;

-- ---------------------------------------------------------------- call lifecycle (edge function drives these)

create function public.dialer_set_selected_caller(p_phone text) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); n text := private.norm_e164(p_phone);
begin
  if n = '' then
    raise exception 'Selected caller ID is not a valid phone number. Use a complete number with country code, for example +13055551234.';
  end if;
  if not p.all_numbers and not exists (select 1 from public.caller_assignments a where a.user_id = p.id and a.phone = n) then
    raise exception 'This number has not been assigned to you. Ask your supervisor.';
  end if;
  update public.profiles set selected_caller_id = n where id = p.id;
  return n;
end $$;

-- Validates everything that can be checked without MightyCall, then takes a 30s dial lock (expires by itself).
create function public.dialer_claim_call(p_seq bigint, p_destination text, p_mode text default 'new') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads; opts jsonb; opt jsonb; dest text; v_to text;
begin
  l := private.lead_for(p, p_seq);
  opts := private.phone_options(l.company_number, l.owner_number);
  dest := regexp_replace(coalesce(nullif(btrim(p_destination), ''), private.first_valid_phone(opts)), '\D', '', 'g');
  select o.value into opt from jsonb_array_elements(opts) as o(value)
   where regexp_replace(o.value ->> 'number', '\D', '', 'g') = dest limit 1;
  if opt is null then raise exception 'Choose one of the Company Number or Owner Number buttons before dialing.'; end if;
  v_to := private.norm_e164(opt ->> 'number');
  if v_to = '' then
    raise exception 'Selected lead phone number is not a valid phone number. Use a complete number with country code, for example +13055551234.';
  end if;
  if private.is_dnc(l.do_not_call) then raise exception 'This lead is marked Do Not Call. No call was placed.'; end if;
  if lower(btrim(l.lead_status)) in ('call initiated', 'calling', 'in progress') then
    raise exception 'This lead already has a call in progress. No duplicate call was placed.';
  end if;
  if not private.queue_match(l.lead_status, p_mode) then
    raise exception 'This lead is no longer eligible for the selected % queue. Refresh before dialing.', private.mode_label(p_mode);
  end if;
  if l.dial_lock_until is not null and l.dial_lock_until > now() then
    raise exception 'Another dial request is being processed. Please wait and try again.';
  end if;
  update public.leads set dial_lock_until = now() + interval '30 seconds' where id = l.id;
  return jsonb_build_object('to', v_to, 'rowNumber', l.seq);
end $$;

create function public.dialer_release_call(p_seq bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me();
begin
  update public.leads set dial_lock_until = null where seq = p_seq and sheet_name = p.sheet_name;
end $$;

-- MightyCall accepted the call: record it, and remember the pre-call values for Undo.
create function public.dialer_mark_call_started(p_seq bigint, p_from text, p_call_id text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads;
begin
  l := private.lead_for(p, p_seq);
  delete from public.pending_calls where created_at < now() - interval '1 day';
  insert into public.pending_calls (user_id, lead_id, baseline) values (p.id, l.id, jsonb_build_object(
    'leadStatus', l.lead_status, 'lastCallResult', l.last_call_result, 'description', l.description,
    'email', l.email, 'personOnCall', l.person_on_call, 'note', l.note,
    'phoneNumberColors', private.clean_colors(l.phone_colors, private.phone_options(l.company_number, l.owner_number))))
  on conflict (user_id, lead_id) do update set baseline = excluded.baseline, created_at = now();
  -- The old call id is cleared on purpose: keeping it would let polling "match" the previous, finished call.
  update public.leads set attempts = attempts + 1, last_dialed = now(), last_call_result = '', call_duration = '',
    lead_status = 'Call Initiated', call_id = coalesce(p_call_id, ''), dial_lock_until = null
  where id = l.id;
  update public.profiles set selected_caller_id = p_from where id = p.id;
  return jsonb_build_object('rowNumber', l.seq);
end $$;

create function public.dialer_poll_context(p_seq bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads;
begin
  select * into l from public.leads where seq = p_seq and sheet_name = p.sheet_name;
  if l.id is null then raise exception 'Invalid lead row: %', p_seq; end if;
  return jsonb_build_object('lead', private.lead_json(l),
    'done', lower(btrim(l.lead_status)) in ('call ended', 'completed', 'voicemail', 'voicemail 2', 'voicemail 3', 'wrong number'));
end $$;

-- p_call: {callId, callStatus, dateTimeUtc, duration} extracted from the MightyCall call record.
create function public.dialer_apply_call(p_seq bigint, p_call jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.me(); l public.leads; v_when timestamptz;
begin
  l := private.lead_for(p, p_seq);
  begin v_when := (p_call ->> 'dateTimeUtc')::timestamptz; exception when others then v_when := null; end;
  update public.leads set lead_status = 'Call Ended',
    last_call_result = coalesce(nullif(p_call ->> 'callStatus', ''), 'Call Ended'),
    last_dialed = coalesce(v_when, last_dialed),
    call_duration = coalesce(p_call ->> 'duration', call_duration),
    call_id = coalesce(nullif(p_call ->> 'callId', ''), call_id)
  where id = l.id returning * into l;
  return private.lead_json(l);
end $$;

-- ---------------------------------------------------------------- supervisor RPCs

create function public.dialer_admin_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare p public.profiles := private.require_supervisor();
begin
  return jsonb_build_object(
    'me', jsonb_build_object('id', p.id, 'role', p.role),
    'users', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', u.id, 'username', u.username, 'name', u.full_name, 'role', u.role, 'roleLabel', u.role_label,
        'sheetName', u.sheet_name, 'enabled', u.enabled, 'allNumbers', u.all_numbers,
        'selectedCallerId', coalesce(u.selected_caller_id, ''),
        'assigned', (select coalesce(jsonb_agg(a.phone order by a.phone), '[]'::jsonb)
                     from public.caller_assignments a where a.user_id = u.id))
        order by (u.role = 'supervisor') desc, (u.role = 'admin') desc, u.full_name), '[]'::jsonb)
      from public.profiles u),
    'lastSync', (select coalesce(jsonb_object_agg(r.kind, jsonb_build_object(
        'at', r.finished_at, 'ok', r.ok, 'summary', r.summary, 'error', r.error)), '{}'::jsonb)
      from (select distinct on (kind) * from public.sync_runs where finished_at is not null order by kind, id desc) r));
end $$;

-- Replaces the numbers an agent may dial from. Supervisors cannot edit admins.
create function public.dialer_admin_set_assignments(p_user uuid, p_numbers text[], p_all_numbers boolean default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.profiles := private.require_supervisor(); t public.profiles; n text; clean text[] := '{}';
begin
  select * into t from public.profiles where id = p_user;
  if t.id is null then raise exception 'User not found.'; end if;
  if t.role = 'admin' and p.role <> 'admin' then raise exception 'Only an admin can change an admin account.'; end if;
  foreach n in array coalesce(p_numbers, '{}') loop
    if private.norm_e164(n) = '' then raise exception 'Invalid phone number: %', n; end if;
    clean := clean || private.norm_e164(n);
  end loop;
  delete from public.caller_assignments where user_id = t.id and phone <> all (clean);
  insert into public.caller_assignments (user_id, phone, assigned_by)
    select t.id, c, p.id from unnest(clean) as c on conflict (user_id, phone) do nothing;
  update public.profiles set all_numbers = coalesce(p_all_numbers, all_numbers) where id = t.id returning * into t;
  -- A previously selected caller ID that is no longer allowed would block dialing; reset it.
  if not t.all_numbers and t.selected_caller_id is not null and not (t.selected_caller_id = any (clean)) then
    update public.profiles set selected_caller_id = null where id = t.id;
  end if;
  return jsonb_build_object('success', true, 'assigned', to_jsonb(clean), 'allNumbers', t.all_numbers);
end $$;

-- ---------------------------------------------------------------- grants

-- Postgres grants EXECUTE to PUBLIC by default: lock every RPC down, then open exactly what the app needs.
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'dialer\_%' loop
    execute format('revoke all on function %s from public, anon', f.sig);
    execute format('grant execute on function %s to authenticated, service_role', f.sig);
  end loop;
end $$;
grant execute on function public.dialer_login_profiles() to anon;

-- ---------------------------------------------------------------- Google Sheets sync helpers (service_role only)

-- Leads changed since they were last mirrored to the Sheet.
create function public.sync_dirty_leads(p_limit int default 500) returns setof public.leads
language sql stable set search_path = '' as $$
  select * from public.leads where synced_at is null or updated_at > synced_at order by sheet_name, seq limit p_limit
$$;

-- synced_at := the updated_at value that was pushed, so a lead edited mid-push stays dirty.
create function public.sync_mark_synced(p_ids uuid[], p_stamps timestamptz[]) returns void
language sql set search_path = '' as $$
  update public.leads l set synced_at = s.stamp from unnest(p_ids, p_stamps) as s(id, stamp) where l.id = s.id
$$;

revoke all on function public.sync_dirty_leads(int), public.sync_mark_synced(uuid[], timestamptz[]) from public, anon, authenticated;
grant execute on function public.sync_dirty_leads(int), public.sync_mark_synced(uuid[], timestamptz[]) to service_role;
