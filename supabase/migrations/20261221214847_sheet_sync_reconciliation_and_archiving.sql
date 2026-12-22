alter table public.leads
  add column if not exists archived_at timestamptz;

create or replace function private.eligible(l public.leads, p_mode text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select l.archived_at is null
     and private.queue_match(l.lead_status, p_mode)
     and not private.is_dnc(l.do_not_call)
     and (
       private.norm_e164(l.company_number) <> ''
       or exists (
         select 1 from unnest(private.split_phones(l.owner_number)) as p(n)
          where private.norm_e164(p.n) <> ''
       )
     )
$$;

create or replace function private.lead_for(p public.profiles, p_seq bigint)
returns public.leads
language plpgsql
security definer
set search_path = ''
as $$
declare l public.leads;
begin
  select * into l
    from public.leads
   where seq = p_seq and sheet_name = p.sheet_name and archived_at is null
   for update;
  if l.id is null then raise exception 'Invalid or archived lead row: %', p_seq; end if;
  return l;
end
$$;

create or replace function public.sync_dirty_leads(p_limit integer default 500)
returns setof public.leads
language sql
stable
set search_path = ''
as $$
  select * from public.leads
   where archived_at is null
     and (synced_at is null or updated_at > synced_at)
   order by sheet_name, seq
   limit p_limit
$$;

create or replace function public.sync_reconcile_sheet_leads(p_sheet_name text, p_seen_ids uuid[])
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_archived integer := 0;
  v_revived integer := 0;
  v_protected integer := 0;
  v_seen uuid[] := coalesce(p_seen_ids, array[]::uuid[]);
begin
  if nullif(btrim(p_sheet_name), '') is null then raise exception 'A Sheet tab name is required.'; end if;

  update public.leads
     set archived_at = null, updated_at = now(), synced_at = now()
   where sheet_name = p_sheet_name and archived_at is not null and id = any(v_seen);
  get diagnostics v_revived = row_count;

  select count(*)::integer into v_protected
    from public.leads l
   where l.sheet_name = p_sheet_name and l.archived_at is null
     and not (l.id = any(v_seen))
     and (
       exists (select 1 from public.pending_calls pc where pc.lead_id = l.id)
       or lower(btrim(l.lead_status)) in ('call initiated', 'calling', 'in progress')
     );

  update public.leads l
     set archived_at = now(), updated_at = now(), synced_at = now()
   where l.sheet_name = p_sheet_name and l.archived_at is null
     and not (l.id = any(v_seen))
     and not exists (select 1 from public.pending_calls pc where pc.lead_id = l.id)
     and lower(btrim(l.lead_status)) not in ('call initiated', 'calling', 'in progress');
  get diagnostics v_archived = row_count;

  return jsonb_build_object(
    'archived', v_archived, 'revived', v_revived, 'protected', v_protected,
    'activeRows', (select count(*)::integer from public.leads where sheet_name = p_sheet_name and archived_at is null),
    'seenRows', cardinality(v_seen)
  );
end
$$;

revoke all on function public.sync_reconcile_sheet_leads(text, uuid[]) from public, anon, authenticated;
grant execute on function public.sync_reconcile_sheet_leads(text, uuid[]) to service_role;
