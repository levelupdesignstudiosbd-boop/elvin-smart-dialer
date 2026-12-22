-- Contact and phone-colour edits must be marked dirty so the scheduled
-- Google Sheets push includes them. Keep the existing auth and ownership checks.
create or replace function public.dialer_save_contact(
  p_seq bigint,
  p_email text,
  p_person text,
  p_colors jsonb default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.profiles := private.me();
  l public.leads;
  v_email text := btrim(coalesce(p_email, ''));
  v_person text := btrim(coalesce(p_person, ''));
begin
  l := private.lead_for(p, p_seq);
  perform private.check_contact(v_email, v_person);

  update public.leads
     set email = v_email,
         person_on_call = v_person,
         phone_colors = case
           when p_colors is null then phone_colors
           else private.clean_colors(p_colors, private.phone_options(company_number, owner_number))
         end,
         updated_at = clock_timestamp()
   where id = l.id
   returning * into l;

  return jsonb_build_object(
    'success', true,
    'email', l.email,
    'personOnCall', l.person_on_call,
    'phoneNumberColors', private.clean_colors(l.phone_colors, private.phone_options(l.company_number, l.owner_number)),
    'message', 'Email, Person On Call, and phone number colours saved.'
  );
end
$$;
