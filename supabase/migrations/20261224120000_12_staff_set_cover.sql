-- Staff add or replace the cover of a book that is still in the pipeline (flow 12 rule 41).
--
-- staff_revise_book (03-16) covers live books: a new cover there is a new revision that another
-- Publisher publishes. A book nobody has approved yet had no way to get a cover from the console.
-- staff_set_cover changes the cover of the open revision itself: it still has to pass review, so
-- nothing reaches readers here. Refused for a scheduled revision (already approved), one being
-- processed (the Worker is reading its files) and a draft whose files have not arrived.
--
-- Covers stay immutable: every upload has its own id and lives at src/{upload id}/cover, so the
-- revision only points at the new one. A cover's id is therefore no longer always a revision's id,
-- and public_cover_key looks a cover up by either.

create index book_revisions_cover_key_idx on public.book_revisions (cover_key) where cover_key is not null;

-- Worker (service role) for a Publisher (p_actor). p_upload: the id in the cover's upload token.
-- p_cover: {sha256, flags: [{check_key, message}]}, from the uploaded bytes.
create function public.staff_set_cover(p_rev uuid, p_upload uuid, p_cover jsonb, p_note text default null,
                                       p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid;
  v_rev public.book_revisions;
  v_key text := format('src/%s/cover', p_upload);
  v_title text;
  v_score int;
begin
  perform public._require_service('staff_set_cover');
  v_uid := public._actor(p_actor, array['publisher']::public.staff_role[], 'staff_set_cover');
  v_rev := public._lock_revision(p_rev);
  if v_rev.status = 'processing' then
    raise exception 'staff_set_cover: this book is still being processed' using errcode = 'check_violation';
  end if;
  if v_rev.status not in ('draft', 'with_desk', 'needs_fixes', 'ready_for_review')
     or (v_rev.status = 'draft' and coalesce(v_rev.draft_step, 'upload') not in ('chapters', 'preview')) then
    raise exception 'staff_set_cover: this revision cannot take a new cover' using errcode = 'check_violation';
  end if;
  if p_upload is null or nullif(p_cover ->> 'sha256', '') is null then
    raise exception 'staff_set_cover: the new cover has not arrived' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.book_revisions where id = p_upload or cover_key = v_key) then
    raise exception 'staff_set_cover: this cover was already saved' using errcode = 'unique_violation';
  end if;

  update public.book_revisions set cover_key = v_key, cover_sha256 = p_cover ->> 'sha256' where id = p_rev;

  -- The old cover's flags go with it; the new one brings its own.
  update public.book_flags set status = 'fixed', fixed_by = v_uid
   where revision_id = p_rev and status = 'open' and check_key in ('cover_too_small', 'cover_aspect');
  perform public._insert_flags(p_rev, p_cover -> 'flags', 'worker');
  -- An update already compared with the live revision; one not sealed yet is compared at its seal.
  update public.revision_diffs d
     set cover_changed = (p_cover ->> 'sha256') is distinct from b.cover_sha256
    from public.book_revisions b
   where d.revision_id = p_rev and b.id = d.base_revision_id;
  v_score := public._rescore(p_rev);

  select title into v_title from public.books where id = v_rev.book_id;
  perform public._audit(v_uid, 'books', 'book.set_cover', 'book_revision', p_rev::text, v_title,
    format('%s the cover of revision %s', case when v_rev.cover_sha256 is null then 'Added' else 'Replaced' end,
           v_rev.revision_no),
    jsonb_build_object('cover_key', v_rev.cover_key, 'cover_sha256', v_rev.cover_sha256),
    jsonb_build_object('cover_key', v_key, 'cover_sha256', p_cover ->> 'sha256'),
    nullif(trim(p_note), ''));

  return jsonb_build_object('book_id', v_rev.book_id, 'revision_id', p_rev, 'revision_no', v_rev.revision_no,
                            'status', v_rev.status, 'cover_key', v_key, 'readiness', v_score);
end $$;

revoke all on function public.staff_set_cover(uuid, uuid, jsonb, text, uuid) from public, anon, authenticated;
grant execute on function public.staff_set_cover(uuid, uuid, jsonb, text, uuid) to service_role;

-- p_rev: a revision's id (its current cover) or a cover's own id. Same release rules as before.
create or replace function public.public_cover_key(p_rev uuid) returns text
language sql stable security definer set search_path = '' as $$
  select r.cover_key
  from public.book_revisions r
  join public.books b on b.id = r.book_id
  where (r.id = p_rev or r.cover_key = format('src/%s/cover', p_rev))
    and r.cover_key is not null
    and (r.published_at is not null or (r.status = 'scheduled' and b.status = 'scheduled'))
    and r.status not in ('taken_down', 'rejected')
    and b.status in ('live', 'scheduled', 'unpublished')
    and b.claim_hold_at is null
  order by (r.cover_key = format('src/%s/cover', p_rev)) desc
  limit 1
$$;
