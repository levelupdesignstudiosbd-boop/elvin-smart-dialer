-- Agent-triggered immediate pushes may read and mark dirty rows from one assigned tab only.
-- Global sync_dirty_leads remains reserved for the supervisor and scheduled sync paths.
create or replace function public.sync_dirty_leads_for_tab(
  p_sheet_name text,
  p_limit integer default 500
)
returns setof public.leads
language sql
stable
set search_path = ''
as $$
  select *
    from public.leads
   where sheet_name = p_sheet_name
     and archived_at is null
     and (synced_at is null or updated_at > synced_at)
   order by seq
   limit greatest(1, least(coalesce(p_limit, 500), 5000))
$$;

revoke all on function public.sync_dirty_leads_for_tab(text, integer) from public, anon, authenticated;
grant execute on function public.sync_dirty_leads_for_tab(text, integer) to service_role;
