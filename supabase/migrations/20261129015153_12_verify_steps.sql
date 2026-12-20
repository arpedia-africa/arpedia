-- Flow 11 rule 18 (spec check 11-10): the processing screen moved its steps on with time because the
-- verification Worker said nothing until it was done. It now marks each stage as it passes it, in
-- the revision's `steps` (already returned by get_revision_status; finalize starts it afresh):
--   file_read      the package opened safely
--   text_cleaned   text and quotes cleaned
--   chapters_found chapters split (complete_verify stamps it again at the end)
--   preview_built  the working copy with the free preview saved
--   screened       cover, plagiarism and content checks done
-- Service role only. A stale run (older generation, or no longer processing) changes nothing.
create function public.mark_revision_steps(p_rev uuid, p_generation int, p_steps text[]) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_rev public.book_revisions;
  v_step text;
begin
  perform public._require_service('mark_revision_steps');
  if p_steps is null or cardinality(p_steps) = 0
     or not p_steps <@ array['file_read', 'text_cleaned', 'chapters_found', 'preview_built', 'screened'] then
    raise exception 'mark_revision_steps: unknown step' using errcode = 'invalid_parameter_value';
  end if;
  select * into v_rev from public.book_revisions where id = p_rev;
  if v_rev.id is null or v_rev.generation <> p_generation or v_rev.status <> 'processing' then
    return false;
  end if;
  foreach v_step in array p_steps loop
    perform public._step(p_rev, v_step);
  end loop;
  return true;
end $$;
revoke all on function public.mark_revision_steps(uuid, int, text[]) from public, anon, authenticated;
grant execute on function public.mark_revision_steps(uuid, int, text[]) to service_role;
