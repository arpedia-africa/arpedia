-- Flow 12 rules 35a to 35c: staff arrange and edit a book while it waits for review, see where it came
-- from, and its author is told what was changed. The book stays in Ready for review: record_review_edit
-- starts a new generation, and publish_revision refuses a generation that is not sealed yet, so what is
-- approved is always what was packed.

alter table public.book_revisions
  -- Names and dates saved inside the uploaded file; null until the Worker has read it.
  add column file_details jsonb,
  -- The author ticked "I own the rights to this book" when sending it. Staff uploads are in the audit log.
  add column rights_confirmed_at timestamptz,
  add column rights_confirmed_by uuid references public.profiles (id) on delete set null;

-- The same paragraphs in another author's book.
create index paragraph_anchors_same_text_idx on public.paragraph_anchors (fingerprint);

-- ─── Saving staff edits ─────────────────────────────────────────────────────
-- Worker only, for a Publisher (p_actor). The Worker has written the new working copy as the next
-- version; p_result is what it comes to (as for confirm_chapters) and p_changes says in words what
-- changed. p_meta holds only the details that changed. p_restore: back to the author's version.
create function public.record_review_edit(p_rev uuid, p_expected_version int, p_actor uuid, p_result jsonb,
                                          p_changes text[], p_meta jsonb default '{}',
                                          p_restore boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid;
  v_rev public.book_revisions;
  v_old public.book_revisions;
  v_book public.books;
  v_meta jsonb;
begin
  perform public._require_service('record_review_edit');
  v_actor := public._actor(p_actor, array['publisher']::public.staff_role[], 'record_review_edit');
  v_old := public._lock_revision(p_rev);
  select * into v_book from public.books where id = v_old.book_id;
  if v_old.status <> 'ready_for_review' then
    raise exception 'This book is no longer waiting for review.' using errcode = 'check_violation';
  end if;
  if v_old.work_version <> p_expected_version then
    raise exception 'Someone else changed this book. Reload to see their changes.' using errcode = 'serialization_failure';
  end if;
  if coalesce(cardinality(p_changes), 0) = 0 then
    raise exception 'Nothing changed yet.' using errcode = 'invalid_parameter_value';
  end if;
  select coalesce(jsonb_object_agg(key, case when jsonb_typeof(value) = 'string'
                                             then to_jsonb(btrim(value #>> '{}')) else value end), '{}')
  into v_meta from jsonb_each(coalesce(p_meta, '{}'))
  where key in ('title', 'subtitle', 'description', 'genres', 'content_notes', 'age')
     or (key = 'original_author' and v_book.is_classic);
  if coalesce(v_meta ->> 'title', 'x') = '' or length(v_meta ->> 'title') > 200
     or length(v_meta ->> 'subtitle') > 200 or length(v_meta ->> 'description') > 5000
     or (v_meta ? 'genres' and (jsonb_typeof(v_meta -> 'genres') <> 'array'
                                -- Going back may leave none, if the upload had none.
                                or jsonb_array_length(v_meta -> 'genres') not between (case when p_restore then 0 else 1 end) and 5))
     or (v_meta ? 'content_notes' and (jsonb_typeof(v_meta -> 'content_notes') <> 'array'
                                       or jsonb_array_length(v_meta -> 'content_notes') > 10)) then
    raise exception 'Check the book details.' using errcode = 'invalid_parameter_value';
  end if;

  update public.book_revisions set
    work_version = work_version + 1, generation = generation + 1, last_activity_at = now(),
    meta = coalesce(meta, '{}') || v_meta,
    age_rating = case when v_meta ? 'age' then nullif(v_meta ->> 'age', '') else age_rating end,
    content_notes = case when v_meta ? 'content_notes'
                         then array(select jsonb_array_elements_text(v_meta -> 'content_notes')) else content_notes end
  where id = p_rev returning * into v_rev;
  -- A book nobody has read yet shows its new details at once; a live one gets them when published.
  if v_book.current_revision_id is null then
    update public.books set
      title = coalesce(v_meta ->> 'title', title),
      subtitle = coalesce(v_meta ->> 'subtitle', subtitle),
      description = coalesce(v_meta ->> 'description', description),
      original_author = coalesce(nullif(v_meta ->> 'original_author', ''), original_author),
      genres = case when v_meta ? 'genres'
                    then array(select jsonb_array_elements_text(v_meta -> 'genres')) else genres end
    where id = v_book.id;
  end if;

  perform public._apply_counts(p_rev, p_result);
  perform public._replace_chapters(p_rev, p_result -> 'chapters');
  delete from public.book_flags f where f.revision_id = p_rev and f.source = 'worker' and f.status = 'open'
    and f.check_key in (select jsonb_array_elements_text(p_result -> 'check_keys'));
  perform public._insert_flags(p_rev, p_result -> 'flags', 'worker');

  if p_restore then
    update public.book_fixes set undone_at = now()
     where revision_id = p_rev and undone_at is null and op ->> 'op' = 'review_edit';
  end if;
  insert into public.book_fixes (revision_id, op, inverse, work_version, staff_id)
  values (p_rev,
          jsonb_build_object('op', case when p_restore then 'review_restore' else 'review_edit' end,
                             'changes', to_jsonb(p_changes), 'meta', v_meta),
          -- `details`: what the page showed before this change (as reviewDetails in packages/convert).
          jsonb_build_object('restore_version', v_old.work_version, 'meta', v_old.meta, 'details', jsonb_build_object(
            'title', coalesce(v_old.meta ->> 'title', v_book.title),
            'subtitle', coalesce(v_old.meta ->> 'subtitle', v_book.subtitle, ''),
            'description', coalesce(v_old.meta ->> 'description', v_book.description, ''),
            'genres', coalesce(v_old.meta -> 'genres', to_jsonb(v_book.genres), '[]'),
            'age', coalesce(v_old.meta ->> 'age', v_old.age_rating, ''),
            'content_notes', case when jsonb_typeof(v_old.meta -> 'content_notes') = 'array'
              then v_old.meta -> 'content_notes' else coalesce(to_jsonb(v_old.content_notes), '[]') end)
            || case when v_book.is_classic then jsonb_build_object('original_author',
                 coalesce(v_old.meta ->> 'original_author', v_book.original_author, '')) else '{}' end),
          v_rev.work_version, v_actor);
  perform public._audit(v_actor, 'books', case when p_restore then 'book.review_restore' else 'book.review_edit' end,
    'book_revision', p_rev::text, v_book.title, left(array_to_string(p_changes, '; '), 500),
    jsonb_build_object('work_version', v_old.work_version, 'words', v_old.words, 'price_credits', v_old.price_credits,
                       'meta', v_old.meta),
    jsonb_build_object('work_version', v_rev.work_version, 'words', (p_result ->> 'words')::int,
                       'price_credits', (p_result ->> 'price_credits')::int, 'changes', to_jsonb(p_changes),
                       'meta', v_meta));
  -- The Worker packs the book straight away; this is the retry if that did not finish.
  perform pgmq.send('book_verify', jsonb_build_object('revision_id', p_rev, 'stage', 'seal',
                                                      'generation', v_rev.generation), 120);
  return jsonb_build_object('work_version', v_rev.work_version, 'generation', v_rev.generation,
                            'readiness', public._rescore(p_rev), 'blocking', public.has_blocking_flag(p_rev));
end $$;

-- seal_failed, now also for a book in review whose edits could not be packed.
create or replace function public.seal_failed(p_rev uuid, p_generation int) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_rev public.book_revisions;
begin
  perform public._require_service('seal_failed');
  v_rev := public._lock_revision(p_rev);
  if v_rev.status not in ('processing', 'ready_for_review') or v_rev.generation <> p_generation
     or v_rev.draft_step is not null or v_rev.sealed_generation = p_generation then
    return false;
  end if;
  perform pgmq.send('book_verify', jsonb_build_object('revision_id', p_rev, 'stage', 'seal',
                                                      'generation', p_generation), 3600);
  if not exists (select 1 from public.audit_log a
                  where a.action = 'book.seal_failed' and a.object_id = p_rev::text) then
    perform public._notify('pipeline_late', jsonb_build_object('revision_id', p_rev, 'status', v_rev.status,
      'role', 'publisher', 'reason', 'seal_failed'));
    perform public._audit(null, 'books', 'book.seal_failed', 'book_revision', p_rev::text, null,
      'Sealing failed three times; retrying hourly');
  end if;
  return true;
end $$;

-- ─── Where a book came from ─────────────────────────────────────────────────
create function public.record_file_details(p_rev uuid, p_details jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public._require_service('record_file_details');
  update public.book_revisions set file_details = coalesce(p_details, '{}') where id = p_rev;
end $$;

-- The author's "I own the rights to this book", kept when they send it.
create function public.record_rights(p_rev uuid, p_actor uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public._require_service('record_rights');
  update public.book_revisions r set rights_confirmed_at = now(), rights_confirmed_by = p_actor
  from public.books b
  where r.id = p_rev and b.id = r.book_id and b.author_id = p_actor;
end $$;

-- Everything the review page's "Where this book came from" shows. Staff only.
create function public.admin_book_origin(p_rev uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r public.book_revisions;
  b public.books;
  v_staff_rights record;
  v_words bigint;
begin
  if not (public.is_staff() and public.staff_mfa_ok()) then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into r from public.book_revisions where id = p_rev;
  if not found then return null; end if;
  select * into b from public.books where id = r.book_id;
  select a.at as created_at, a.actor_name into v_staff_rights from public.audit_log a
   where a.action = 'book.upload_for_author' and a.object_id = p_rev::text order by a.at desc limit 1;
  select coalesce(sum(words), 0) into v_words from public.paragraph_anchors where revision_id = p_rev and words >= 8;

  return jsonb_build_object(
    'uploader', (select full_name from public.profiles where id = r.uploaded_by),
    'by_author', r.uploaded_by is null or r.uploaded_by = b.author_id,
    'author', (select full_name from public.profiles where id = b.author_id),
    'pen_name', (select pen_name from public.author_profiles where user_id = b.author_id),
    'legal_name', (select legal_name from public.author_profiles where user_id = b.author_id),
    'author_since', (select approved_at from public.author_profiles where user_id = b.author_id),
    'live_books', (select count(*) from public.books x where x.author_id = b.author_id and x.status = 'live'),
    'uploaded_at', r.created_at, 'submitted_at', r.submitted_at, 'chapters_confirmed_at', r.chapters_confirmed_at,
    'source_type', r.source_type, 'file_bytes', r.file_bytes, 'sha256', r.source_sha256,
    'file_details', r.file_details,
    'rights', case
      when r.rights_confirmed_at is not null then jsonb_build_object('kind', 'book', 'at', r.rights_confirmed_at)
      when v_staff_rights.created_at is not null
        then jsonb_build_object('kind', 'staff', 'at', v_staff_rights.created_at, 'by', v_staff_rights.actor_name)
      else (select jsonb_build_object('kind', 'agreement', 'at', a.agreement_accepted_at)
              from public.author_applications a
             where a.user_id = b.author_id and a.agreement_accepted_at is not null
             order by a.agreement_accepted_at desc limit 1) end,
    'same_file', coalesce((select jsonb_agg(jsonb_build_object('revision_id', x.id, 'title', o.title,
        'author', p.full_name, 'status', o.status) order by x.created_at)
      from (select distinct on (s.book_id) s.* from public.book_revisions s
              join public.books sb on sb.id = s.book_id
             where s.source_sha256 = r.source_sha256 and s.book_id <> r.book_id
               and sb.author_id is distinct from b.author_id
             order by s.book_id, s.revision_no desc) x
      join public.books o on o.id = x.book_id left join public.profiles p on p.id = o.author_id), '[]'),
    -- Paragraphs of 8 words or more, so greetings and "Chapter One" don't count.
    'same_text', coalesce((
      with mine as (
        select fingerprint, sum(words) as words from public.paragraph_anchors
         where revision_id = p_rev and words >= 8 group by fingerprint
      ), other as (
        select o.id as book_id, o.title, o.author_id, o.status,
               (select min(x.published_at) from public.book_revisions x where x.book_id = o.id) as published_at, coalesce(o.current_revision_id,
                 (select x.id from public.book_revisions x where x.book_id = o.id and x.sealed_generation is not null
                   order by x.revision_no desc limit 1)) as rev
          from public.books o where o.id <> r.book_id and o.author_id is distinct from b.author_id
      ), hits as (
        select a.revision_id, m.fingerprint, m.words from mine m
          join public.paragraph_anchors a on a.fingerprint = m.fingerprint
         group by a.revision_id, m.fingerprint, m.words
      ), books as (
        select o.*, round(100.0 * sum(h.words) / greatest(v_words, 1))::int as pct
          from hits h join other o on o.rev = h.revision_id
         group by o.book_id, o.title, o.author_id, o.status, o.published_at, o.rev
      )
      select jsonb_agg(jsonb_build_object('revision_id', k.rev, 'title', k.title, 'pct', k.pct, 'status', k.status,
               'author', (select full_name from public.profiles where id = k.author_id),
               'since', k.published_at) order by k.pct desc)
        from (select * from books where pct >= 1 order by pct desc limit 3) k), '[]'),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object('kind', e.kind, 'at', e.at, 'who', e.who, 'note', e.note, 'n', e.n)
                       order by e.at desc)
      from (
        select * from (
          select case when x.revision_no = 1 then 'sent' else 'sent_again' end as kind, x.submitted_at as at,
                 (select full_name from public.profiles where id = x.uploaded_by) as who, null::text as note,
                 x.revision_no as n
            from public.book_revisions x where x.book_id = r.book_id and x.submitted_at is not null
          union all
          select 'published', x.published_at, (select full_name from public.profiles where id = x.published_by), null,
                 x.revision_no
            from public.book_revisions x where x.book_id = r.book_id and x.published_at is not null
          union all
          select 'sent_back', s.sent_at, (select full_name from public.profiles where id = s.sent_by),
                 left(coalesce(nullif(btrim(s.note), ''),
                   case when jsonb_typeof(s.issues -> 0) = 'string' then s.issues ->> 0
                        else s.issues -> 0 ->> 'text' end), 160),
                 x.revision_no
            from public.send_backs s join public.book_revisions x on x.id = s.revision_id where x.book_id = r.book_id
          union all
          select f.op ->> 'op', f.created_at, (select full_name from public.profiles where id = f.staff_id), null,
                 jsonb_array_length(coalesce(f.op -> 'changes', '[]'))
            from public.book_fixes f join public.book_revisions x on x.id = f.revision_id
           where x.book_id = r.book_id and f.op ->> 'op' in ('review_edit', 'review_restore')
        ) every order by at desc limit 12) e), '[]'));
end $$;

-- ─── Telling the author ─────────────────────────────────────────────────────
-- When a book staff edited in review goes live, its author hears what was changed.
create function public._tell_review_edits() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_changes jsonb;
begin
  -- Several saves of one chapter say the same line: once is enough.
  select jsonb_agg(x.v order by x.first) into v_changes from (
    select e.v, min(e.n) as first from (
      select c.v, row_number() over (order by f.created_at, c.ord) as n
      from public.book_fixes f cross join lateral jsonb_array_elements(f.op -> 'changes') with ordinality c(v, ord)
      where f.revision_id = new.id and f.undone_at is null and f.op ->> 'op' = 'review_edit') e
    group by e.v) x;
  if v_changes is not null and not (select is_classic from public.books where id = new.book_id) then
    perform public._notify('book_edited', jsonb_build_object('revision_id', new.id, 'book_id', new.book_id,
      'author_id', (select author_id from public.books where id = new.book_id), 'changes', v_changes));
  end if;
  return null;
end $$;
create trigger book_revisions_tell_review_edits after update of status on public.book_revisions
  for each row when (new.status = 'live' and old.status in ('ready_for_review', 'scheduled'))
  execute function public._tell_review_edits();

revoke all on function public.record_review_edit(uuid, int, uuid, jsonb, text[], jsonb, boolean),
  public.record_file_details(uuid, jsonb), public.record_rights(uuid, uuid), public.admin_book_origin(uuid),
  public._tell_review_edits() from public, anon, authenticated;
grant execute on function public.record_review_edit(uuid, int, uuid, jsonb, text[], jsonb, boolean),
  public.record_file_details(uuid, jsonb), public.record_rights(uuid, uuid) to service_role;
grant execute on function public.admin_book_origin(uuid) to authenticated, service_role;
