-- Flow 12 rules 35a to 35c: staff edits in review, where a book came from, and telling the author.
begin;
create extension if not exists pgtap with schema extensions;
select plan(40);

create function pg_temp.as_service() returns void language plpgsql as $$
begin
  perform set_config('role', 'service_role', true);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
end $$;
create function pg_temp.as_owner() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '', true);
  perform set_config('role', 'postgres', true);
end $$;
create function pg_temp.as_staff(n int) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', '12e00000-0000-4000-a000-00000000000' || n,
    'role', 'authenticated', 'aal', 'aal2', 'amr', jsonb_build_array(jsonb_build_object('method', 'totp',
    'timestamp', extract(epoch from now())::bigint)))::text, true);
end $$;

-- 1 author, 2 publisher, 3 moderator, 4 another author.
insert into auth.users (id, email, last_sign_in_at)
select ('12e00000-0000-4000-a000-00000000000' || n)::uuid, 'u' || n || '@t12e.local', now() from generate_series(1, 4) n;
insert into public.profiles (id, full_name, is_author) values
  ('12e00000-0000-4000-a000-000000000001', 'Esther Akande', true),
  ('12e00000-0000-4000-a000-000000000002', 'Pub Lisher', false),
  ('12e00000-0000-4000-a000-000000000003', 'Mod Erator', false),
  ('12e00000-0000-4000-a000-000000000004', 'Folasade Bright', true)
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.staff_roles (user_id, role) values
  ('12e00000-0000-4000-a000-000000000002', 'publisher'),
  ('12e00000-0000-4000-a000-000000000003', 'moderator');
insert into public.author_profiles (user_id, pen_name, approved_at)
values ('12e00000-0000-4000-a000-000000000001', 'E. A. Morayo', '2026-09-03');

-- Book 1 waits for review, book 2 (another author) is live, book 3 needs fixes.
insert into public.books (id, author_id, title, genres, status) values
  ('12e00000-0000-4000-c000-000000000001', '12e00000-0000-4000-a000-000000000001', 'Garden', '{Fiction}', 'draft'),
  ('12e00000-0000-4000-c000-000000000002', '12e00000-0000-4000-a000-000000000004', 'The Pepper Garden', '{Fiction}', 'live'),
  ('12e00000-0000-4000-c000-000000000003', '12e00000-0000-4000-a000-000000000001', 'Other', '{Fiction}', 'draft');
insert into public.book_revisions (id, book_id, revision_no, status, draft_step, uploaded_by, submitted_at, published_at,
                                   source_type, source_sha256, meta, work_version, generation, sealed_generation,
                                   sealed_work_version, words, pages, price_credits, manifest_key)
values
  ('12e00000-0000-4000-d000-000000000001', '12e00000-0000-4000-c000-000000000001', 1, 'ready_for_review', null,
   '12e00000-0000-4000-a000-000000000001', now() - interval '4 days', null, 'epub', 'same',
   '{"title":"Garden","age":"16+"}', 2, 1, 1, 2, 2000, 8, 4, 'm'),
  ('12e00000-0000-4000-d000-000000000002', '12e00000-0000-4000-c000-000000000002', 1, 'live', null,
   '12e00000-0000-4000-a000-000000000004', now() - interval '99 days', now() - interval '98 days', 'epub', 'same',
   '{"title":"The Pepper Garden"}', 0, 1, 1, 0, 2000, 8, 4, 'm'),
  ('12e00000-0000-4000-d000-000000000003', '12e00000-0000-4000-c000-000000000003', 1, 'needs_fixes', null,
   '12e00000-0000-4000-a000-000000000001', now(), null, 'docx', 'x', '{}', 0, 1, 1, 0, 2000, 8, 4, 'm');
update public.books set current_revision_id = '12e00000-0000-4000-d000-000000000002'
 where id = '12e00000-0000-4000-c000-000000000002';
insert into public.book_flags (revision_id, check_key, weight, message) values
  ('12e00000-0000-4000-d000-000000000001', 'chapter_title', 4, 'Chapter 1 has no title.'),
  ('12e00000-0000-4000-d000-000000000001', 'cover_too_small', 8, 'Small cover');
-- 4 paragraphs of 10 words; one is also in book 2, and so is a short line that must not count.
insert into public.paragraph_anchors (revision_id, para_id, chapter_uid, ord, fingerprint, words) values
  ('12e00000-0000-4000-d000-000000000001', 'p1', gen_random_uuid(), 0, 'fa', 10),
  ('12e00000-0000-4000-d000-000000000001', 'p2', gen_random_uuid(), 1, 'fb', 10),
  ('12e00000-0000-4000-d000-000000000001', 'p3', gen_random_uuid(), 2, 'fc', 10),
  ('12e00000-0000-4000-d000-000000000001', 'p4', gen_random_uuid(), 3, 'fd', 10),
  ('12e00000-0000-4000-d000-000000000001', 'p5', gen_random_uuid(), 4, 'short', 2),
  ('12e00000-0000-4000-d000-000000000002', 'q1', gen_random_uuid(), 0, 'fa', 10),
  ('12e00000-0000-4000-d000-000000000002', 'q2', gen_random_uuid(), 1, 'fa', 10),
  ('12e00000-0000-4000-d000-000000000002', 'q3', gen_random_uuid(), 2, 'short', 2);

create function pg_temp.save(rev int, ver int, changes text[], meta jsonb default '{}', actor int default 2,
                             back boolean default false, flags jsonb default '[]') returns jsonb
language sql as $$
  select public.record_review_edit(('12e00000-0000-4000-d000-00000000000' || rev)::uuid, ver,
    ('12e00000-0000-4000-a000-00000000000' || actor)::uuid,
    jsonb_build_object('words', 1500, 'pages', 6, 'price_credits', 3, 'preview_percent', 10,
      'preview_cut_para_id', 'p1', 'preview_cut_chapter_uid', '12e00000-0000-4000-e000-000000000001',
      'free_through_ord', -1, 'flags', flags, 'check_keys', '["chapter_title","too_short"]'::jsonb,
      'chapters', jsonb_build_array(jsonb_build_object('chapter_uid', '12e00000-0000-4000-e000-000000000001', 'ord', 0,
        'title', 'Eleven Peppers', 'words', 1500, 'words_before', 0, 'pages', 6, 'price_credits', 3))),
    changes, meta, back)
$$;
create function pg_temp.origin(n int default 1) returns jsonb language sql as $$
  select public.admin_book_origin(('12e00000-0000-4000-d000-00000000000' || n)::uuid)
$$;
grant execute on all functions in schema pg_temp to authenticated, service_role;

-- ─── Who may save ───────────────────────────────────────────────────────────
select pg_temp.as_staff(2);
select throws_ok($$select pg_temp.save(1, 2, '{x}')$$, '42501', null, 'only the Worker saves edits, not a browser');
select pg_temp.as_service();
select throws_ok($$select pg_temp.save(1, 2, '{x}', '{}', 3)$$, '42501', null, 'a Moderator cannot');
select throws_ok($$select pg_temp.save(1, 2, '{x}', '{}', 1)$$, '42501', null, 'nor the author');
select throws_ok($$select pg_temp.save(1, 1, '{x}')$$, '40001', null, 'an old version is refused');
select throws_ok($$select pg_temp.save(3, 0, '{x}')$$, '23514', null, 'only a book in review');
select throws_ok($$select pg_temp.save(1, 2, '{}')$$, '22023', null, 'something must have changed');
select throws_ok($$select pg_temp.save(1, 2, '{x}', '{"title":"  "}')$$, '22023', null, 'a title cannot be emptied');
select throws_ok($$select pg_temp.save(1, 2, '{x}', '{"genres":[]}')$$, '22023', null, 'nor the genres');

-- ─── Saving ─────────────────────────────────────────────────────────────────
select is(pg_temp.save(1, 2, array['Renamed “CHAPTER 1” to “Eleven Peppers”', 'Changed the title, age rating'],
  '{"title":" Garden of Small Mercies ","age":"13+","price_credits":1,"original_author":"X"}') - 'readiness',
  '{"work_version":3,"generation":2,"blocking":false}', 'a save makes the next version and generation');
select pg_temp.as_owner();
create function pg_temp.rev(n int default 1) returns public.book_revisions language sql as $$
  select * from public.book_revisions where id = ('12e00000-0000-4000-d000-00000000000' || n)::uuid
$$;
select is((pg_temp.rev()).status::text, 'ready_for_review', 'the book stays in review');
select is((pg_temp.rev()).words || '/' || (pg_temp.rev()).price_credits, '1500/3', 'counts and price are the new ones');
select is((pg_temp.rev()).meta, '{"title":"Garden of Small Mercies","age":"13+"}', 'only book details are taken');
select is((pg_temp.rev()).age_rating, '13+', 'the age rating readers see follows');
select is((select title from public.books where id = '12e00000-0000-4000-c000-000000000001'), 'Garden of Small Mercies',
  'a book nobody has read yet takes its title at once');
select is((select string_agg(title, ',') from public.chapters where revision_id = '12e00000-0000-4000-d000-000000000001'),
  'Eleven Peppers', 'the chapter list is replaced');
select is((select string_agg(check_key, ',') from public.book_flags where status = 'open'
            and revision_id = '12e00000-0000-4000-d000-000000000001'), 'cover_too_small',
  'text checks run again; the cover''s flag stays');
select is((select count(*)::int from public.audit_log where action = 'book.review_edit'
            and object_id = '12e00000-0000-4000-d000-000000000001'
            and actor_id = '12e00000-0000-4000-a000-000000000002'), 1, 'the save is in the audit log');
select is((select count(*)::int from pgmq.q_book_verify where message ->> 'revision_id' = '12e00000-0000-4000-d000-000000000001'
            and message ->> 'stage' = 'seal' and message ->> 'generation' = '2'), 1, 'packing is queued as a safety net');

-- ─── Approve waits for packing ──────────────────────────────────────────────
select pg_temp.as_service();
select throws_like($$select public.publish_revision('12e00000-0000-4000-d000-000000000001', null, false,
  '12e00000-0000-4000-a000-000000000002')$$, '%sealed book is not ready%', 'an unpacked book cannot be approved');
select is(public.seal_failed('12e00000-0000-4000-d000-000000000001', 2), true, 'packing that keeps failing is tried again');
select is(public.seal_failed('12e00000-0000-4000-d000-000000000001', 1), false, 'but not for an older save');

-- ─── Going back, then editing again ─────────────────────────────────────────
select is(pg_temp.save(1, 3, array['Went back to the author’s version'], '{"title":"Garden","age":"16+","genres":[]}', 2, true)
  ->> 'work_version', '4', 'going back is a new version too');
select pg_temp.as_owner();
select is((select count(*)::int from public.book_fixes where revision_id = '12e00000-0000-4000-d000-000000000001'
            and op ->> 'op' = 'review_edit' and undone_at is null), 0, 'and the earlier edits no longer count');
select pg_temp.as_service();
select lives_ok($$select pg_temp.save(1, 4, array['Edited the text of “Eleven Peppers”', 'Moved “Two”'])$$, 'edit again');
select lives_ok($$select pg_temp.save(1, 5, array['Edited the text of “Eleven Peppers”'])$$, 'and once more, in the same chapter');
select pg_temp.as_owner();
select is((select array_agg(k order by k) from public.book_fixes f, jsonb_object_keys(f.inverse -> 'details') k
            where f.revision_id = '12e00000-0000-4000-d000-000000000001' and f.work_version = 5),
  '{age,content_notes,description,genres,subtitle,title}', 'a save keeps every detail it can go back to');
select pg_temp.as_service();
select lives_ok($$select public.record_file_details('12e00000-0000-4000-d000-000000000001', '{"author":"Folasade Bright"}')$$,
  'the names in the file are kept');

-- ─── Where it came from ─────────────────────────────────────────────────────
select pg_temp.as_staff(1);
select throws_ok($$select pg_temp.origin()$$, '42501', null, 'readers and authors cannot see it');
select pg_temp.as_staff(2);
select is(pg_temp.origin() - array['same_file', 'same_text', 'history', 'rights', 'uploaded_at', 'submitted_at',
    'chapters_confirmed_at', 'author_since', 'legal_name', 'file_bytes'],
  '{"uploader":"Esther Akande","by_author":true,"author":"Esther Akande","pen_name":"E. A. Morayo","live_books":0,
    "source_type":"epub","sha256":"same","file_details":{"author":"Folasade Bright"}}', 'who sent it, and the file');
select is(pg_temp.origin() -> 'same_text' -> 0 ->> 'title', 'The Pepper Garden', 'the same text in another book');
select is(pg_temp.origin() -> 'same_text' -> 0 ->> 'pct', '25', '10 of 40 words; repeats and short lines do not count');
select is(pg_temp.origin() -> 'same_file' -> 0 ->> 'author', 'Folasade Bright', 'the same file sent by someone else');
select pg_temp.as_owner();
update public.books set author_id = '12e00000-0000-4000-a000-000000000001'
 where id = (select book_id from public.book_revisions where id = '12e00000-0000-4000-d000-000000000002');
select pg_temp.as_staff(2);
select is(jsonb_array_length(pg_temp.origin() -> 'same_file') + jsonb_array_length(pg_temp.origin() -> 'same_text'), 0,
  'the author''s own other books are no warning');
select is(pg_temp.origin() -> 'rights', 'null'::jsonb, 'no rights record is said plainly');
select is((select string_agg(h ->> 'kind', ',' order by h ->> 'kind') from jsonb_array_elements(pg_temp.origin() -> 'history') h),
  'review_edit,review_edit,review_edit,review_restore,sent', 'the history lists what staff did');

-- ─── Rights ─────────────────────────────────────────────────────────────────
select pg_temp.as_service();
select public.record_rights('12e00000-0000-4000-d000-000000000001', '12e00000-0000-4000-a000-000000000004');
select pg_temp.as_owner();
select is((pg_temp.rev()).rights_confirmed_at, null, 'only the book''s author can confirm the rights');
select pg_temp.as_service();
select public.record_rights('12e00000-0000-4000-d000-000000000001', '12e00000-0000-4000-a000-000000000001');
select pg_temp.as_staff(2);
select is(pg_temp.origin() -> 'rights' ->> 'kind', 'book', 'and it shows once they do');

-- ─── Telling the author ─────────────────────────────────────────────────────
select pg_temp.as_owner();
update public.book_revisions set status = 'live' where id = '12e00000-0000-4000-d000-000000000001';
select is((select message -> 'changes' from pgmq.q_book_notify where message ->> 'kind' = 'book_edited'
            and message ->> 'author_id' = '12e00000-0000-4000-a000-000000000001'),
  '["Edited the text of “Eleven Peppers”", "Moved “Two”"]'::jsonb, 'the author hears what changed, not what was undone');
update public.book_revisions set status = 'superseded' where id = '12e00000-0000-4000-d000-000000000001';
update public.book_revisions set status = 'live' where id = '12e00000-0000-4000-d000-000000000001';
select is((select count(*)::int from pgmq.q_book_notify where message ->> 'kind' = 'book_edited'), 1,
  'and only once, not when a book goes back to this version');
select is(has_function_privilege('anon', 'public.admin_book_origin(uuid)', 'execute'), false, 'signed-out people get nothing');

select * from finish();
rollback;
