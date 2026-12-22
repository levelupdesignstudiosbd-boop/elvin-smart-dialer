-- Keep invalid, foreign-agent, and archived lead lookups indistinguishable.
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
  if l.id is null then raise exception 'Invalid lead row'; end if;
  return l;
end
$$;
