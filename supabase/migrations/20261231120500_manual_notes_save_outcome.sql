-- Save a manually entered note and a selected Lead Status without generating an AI description
-- or automatically advancing the dialing queue.
create or replace function public.dialer_save_manual_notes_and_outcome(
  p_seq bigint,
  p_outcome text,
  p_note text,
  p_email text,
  p_person text,
  p_colors jsonb default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p public.profiles := private.me();
  l public.leads;
  v_note text := btrim(coalesce(p_note, ''));
  v_email text := btrim(coalesce(p_email, ''));
  v_person text := btrim(coalesce(p_person, ''));
begin
  if p_outcome is null or p_outcome not in ('Send Email 1', 'Send Email 2', 'Send Email 3', 'Booking', 'Not Interested') then
    raise exception 'Choose a valid Lead Status before saving.';
  end if;

  l := private.lead_for(p, p_seq);
  perform private.check_note(v_note);
  perform private.check_contact(v_email, v_person);
  perform private.save_undo(p, l, 'Manual notes + Lead Status', p_outcome, p_outcome);

  update public.leads
     set lead_status = p_outcome,
         last_call_result = p_outcome,
         note = v_note,
         email = v_email,
         person_on_call = v_person,
         phone_colors = case when p_colors is null then phone_colors
                             else private.clean_colors(p_colors, private.phone_options(company_number, owner_number)) end
   where id = l.id
   returning * into l;

  delete from public.pending_calls where user_id = p.id and lead_id = l.id;

  return jsonb_build_object(
    'success', true,
    'rowNumber', l.seq,
    'leadStatus', l.lead_status,
    'notes', l.note,
    'email', l.email,
    'personOnCall', l.person_on_call,
    'phoneNumberColors', private.clean_colors(l.phone_colors, private.phone_options(l.company_number, l.owner_number)),
    'undoAvailable', true,
    'advanced', false,
    'descriptionGenerated', false,
    'message', 'Manual Notes and Lead Status saved. No description was generated and this lead was not advanced.'
  );
end $$;

revoke all on function public.dialer_save_manual_notes_and_outcome(bigint, text, text, text, text, jsonb) from public, anon;
grant execute on function public.dialer_save_manual_notes_and_outcome(bigint, text, text, text, text, jsonb) to authenticated, service_role;
