-- Free books, original author names, one-Publisher classics, arranging a live book, findable authors.
begin;
create extension if not exists pgtap with schema extensions;
select plan(81);

create function pg_temp.id(p text, n int) returns uuid language sql immutable as $$
  select ('12f00000-0000-4000-' || p || '000-00000000000' || n)::uuid
$$;
create function pg_temp.as_user(n int, p_aal text default 'aal2') returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', '12f00000-0000-4000-a000-00000000000' || n, 'role', 'authenticated', 'aal', p_aal,
      'amr', json_build_array(json_build_object('method', case p_aal when 'aal2' then 'totp' else 'password' end,
        'timestamp', extract(epoch from now())::bigint)))::text, true);
end $$;
create function pg_temp.as_owner() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '', true);
  perform set_config('role', 'postgres', true);
end $$;
create function pg_temp.as_service() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  perform set_config('role', 'service_role', true);
end $$;
grant execute on all functions in schema pg_temp to public;
create function pg_temp.home_authors() returns text[] language sql as $$
  select array_agg(i ->> 'name' order by n) from jsonb_array_elements(public.get_home() -> 'sections') s,
    jsonb_array_elements(s -> 'items') with ordinality as x(i, n) where s ->> 'key' = 'authors'
$$;

-- 1 author, 2 reader, 3 publisher, 4 house, 5 author with no book, 6 suspended author, 7 other author,
-- 8 second publisher, 9 paying reader.
insert into auth.users (id, email) select pg_temp.id('a', n), 'u' || n || '@t12f.local' from generate_series(1, 9) n;
insert into public.profiles (id, full_name, is_author)
select pg_temp.id('a', n), (array['Zuri Writer', 'Reader', 'Publisher', 'x', 'Zubenathi Possible', 'Zubenathi Suspended',
  'Other Writer', 'Publisher Two', 'Payer'])[n], n in (1, 5, 6, 7) from generate_series(1, 9) n
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.author_profiles (user_id, pen_name, status) values (pg_temp.id('a', 6), 'Zubenathi Suspended', 'suspended')
on conflict (user_id) do update set status = 'suspended';
insert into public.staff_roles (user_id, role, active) values (pg_temp.id('a', 3), 'publisher', true),
  (pg_temp.id('a', 8), 'publisher', true);
select pg_temp.as_service();
select public.make_house_author(pg_temp.id('a', 4), 'Arpedia', 'Classics.');
select pg_temp.as_owner();

update public.books set status = 'unpublished' where status = 'live';
delete from public.shelf_items where item_type = 'author';
-- 1 an ordinary paid book, 2 a classic; each has 4 chapters: 0 free, 1 holds the preview cut, 2 and 3 paid.
insert into public.books (id, author_id, title, genres, status, is_classic, original_author) values
  (pg_temp.id('c', 1), pg_temp.id('a', 1), 'Paid Book', '{Fiction}', 'live', false, null),
  (pg_temp.id('c', 2), pg_temp.id('a', 4), 'Tip Lewis', '{Fiction}', 'live', true, 'Isabella Alden');
insert into public.book_revisions (id, book_id, revision_no, status, words, pages, price_credits, preview_percent,
  free_through_ord, preview_cut_para_id, preview_cut_chapter_uid, artifact_prefix, manifest_key, generation,
  sealed_generation, work_version, sealed_work_version, cover_key, cover_sha256, source_type, meta, published_at,
  uploaded_by, draft_step)
select pg_temp.id('d', n), pg_temp.id('c', n), 1, 'live', 40000, 160, 80, 10, 0, 'p1',
  ('12f0000' || n || '-0000-4000-e000-000000000001')::uuid, 'books/x/', 'books/x/manifest.json', 2, 2, 3, 3,
  'src/x' || n || '/cover', 'aa', 'epub', jsonb_build_object('title', case n when 1 then 'Paid Book' else 'Tip Lewis' end),
  now() - interval '3 days', pg_temp.id('a', case n when 1 then 1 else 3 end), null
from generate_series(1, 2) n;
update public.books b set current_revision_id = r.id from public.book_revisions r
where r.book_id = b.id and b.id in (pg_temp.id('c', 1), pg_temp.id('c', 2));
insert into public.chapters (revision_id, chapter_uid, ord, title, words, words_before, pages, price_credits, full_file, free_file)
select pg_temp.id('d', b), ('12f0000' || b || '-0000-4000-e000-00000000000' || n)::uuid, n, 'Ch ' || n, 10000, n * 10000, 40,
  (array[0, 20, 30, 30])[n + 1], 'c' || n || '.full.xhtml', case when n < 2 then 'c' || n || '.free.xhtml' end
from generate_series(1, 2) b, generate_series(0, 3) n;
insert into public.paragraph_anchors (revision_id, para_id, chapter_uid, ord, fingerprint)
select pg_temp.id('d', b), 'b' || b || 'c' || n || 'p' || k, ('12f0000' || b || '-0000-4000-e000-00000000000' || n)::uuid,
  n * 2 + k, 'f' || n || k
from generate_series(1, 2) b, generate_series(0, 3) n, generate_series(0, 1) k;
-- The payer unlocked chapter 2 of the paid book.
insert into public.entitlements (user_id, book_id, scope, chapter_uid, source)
values (pg_temp.id('a', 9), pg_temp.id('c', 1), 'chapter', '12f00001-0000-4000-e000-000000000002', 'chapter');

insert into public.annotations (client_id, user_id, book_id, revision_id, kind, color, chapter_uid, start_para_id, end_para_id, cfi_range, quote)
values (gen_random_uuid(), pg_temp.id('a', 9), pg_temp.id('c', 1), pg_temp.id('d', 1), 'highlight', 'yellow',
  '12f00001-0000-4000-e000-000000000002', 'b1c2p1', 'b1c2p1', 'epubcfi(/6/2)', 'words');
insert into public.reading_progress (user_id, book_id, revision_id, percent, max_percent, chapter_uid, para_id)
values (pg_temp.id('a', 9), pg_temp.id('c', 1), pg_temp.id('d', 1), 60, 60, '12f00001-0000-4000-e000-000000000002', 'b1c2p1');

-- ─── A classic is free ──────────────────────────────────────────────────────
select pg_temp.as_user(2, 'aal1');
select is((select array_agg(c ->> 'access' order by (c ->> 'ord')::int)
           from jsonb_array_elements(public.get_reader_state(pg_temp.id('c', 2)) -> 'chapters') c),
  array['open', 'unlocked', 'unlocked', 'unlocked'], 'a reader with no plan reads every chapter of a classic');
select is(public.entitled_chapters(pg_temp.id('c', 2)) ->> 'all', 'true', 'and may keep the whole book on the phone');
select is(jsonb_array_length(public.entitled_chapters(pg_temp.id('c', 2)) -> 'chapter_uids'), 4, 'with every chapter key');
select is(public.get_reader_state(pg_temp.id('c', 2)) - 'chapters' @> '{"price": 0, "remaining": 0, "owns_book": true, "is_free": true}',
  true, 'the reader sees no price');
select is(public.get_reader_state(pg_temp.id('c', 2)) #>> '{book,author,name}', 'Isabella Alden', 'and the original author');
select is(public.get_book_page(pg_temp.id('c', 2)) @> '{"price": 0, "remaining": 0, "is_free": true, "first_unpaid": null, "unpaid_prices": []}',
  true, 'the book page asks for nothing');
select is(public.get_book_page(pg_temp.id('c', 2)) #>> '{book,author,name}', 'Isabella Alden', 'and names the original author');
select is(public.get_book_about(pg_temp.id('c', 2)) #>> '{author,name}', 'Isabella Alden', 'so does About');
select is(public.unlock_book(pg_temp.id('c', 2), 0, 'key-free-1') ->> 'spent', '0', 'unlocking it costs nothing');
select is(public.unlock_chapter(pg_temp.id('c', 2), '12f00002-0000-4000-e000-000000000002', 'tap', 'key-free-2') ->> 'spent',
  '0', 'nor does a chapter');
select throws_ok($$select public.gift_book(pg_temp.id('c', 2), pg_temp.id('a', 9), null, 0, 'key-free-3')$$,
  'P0001', null, 'and it cannot be sent as a paid gift');
select pg_temp.as_owner();
select is((select count(*)::int from public.credit_ledger where book_id = pg_temp.id('c', 2)), 0, 'no ledger row is written');
select is((select count(*)::int from public.entitlements where book_id = pg_temp.id('c', 2)), 0, 'and no entitlement');
select set_config('role', 'anon', true);
select throws_ok($$select public.get_reader_state(pg_temp.id('c', 2))$$, '42501', null, 'a signed-out visitor still cannot read it');
select pg_temp.as_owner();
update public.books set status = 'unpublished' where id = pg_temp.id('c', 2);
select pg_temp.as_user(2, 'aal1');
select throws_ok($$select public.get_reader_state(pg_temp.id('c', 2))$$, 'P0001', null, 'an unpublished classic is closed');
select pg_temp.as_owner();
update public.books set status = 'live' where id = pg_temp.id('c', 2);

-- ─── An author's free switch ────────────────────────────────────────────────
select pg_temp.as_user(2, 'aal1');
select is((select array_agg(c ->> 'access' order by (c ->> 'ord')::int)
           from jsonb_array_elements(public.get_reader_state(pg_temp.id('c', 1)) -> 'chapters') c),
  array['open', 'partial', 'locked', 'locked'], 'a paid book stays locked');
select is((public.get_book_page(pg_temp.id('c', 1)) ->> 'price')::int, 80, 'at its price');
select throws_ok($$select public.author_set_free(pg_temp.id('c', 1), true)$$, 'P0001', null, 'a reader cannot make it free');
select pg_temp.as_user(7, 'aal1');
select throws_ok($$select public.author_set_free(pg_temp.id('c', 1), true)$$, 'P0001', null, 'nor another author');
select throws_ok($$update public.books set is_free = true where id = pg_temp.id('c', 1)$$, '42501', null,
  'and nobody writes the column directly');
select pg_temp.as_user(1, 'aal1');
select throws_ok($$select public.author_set_free(pg_temp.id('c', 2), false)$$, 'P0001', null, 'an author has no say over a classic');
select is(public.author_set_free(pg_temp.id('c', 1), true) ->> 'is_free', 'true', 'its author makes it free');
select pg_temp.as_user(2, 'aal1');
select is((select count(*)::int from jsonb_array_elements(public.get_reader_state(pg_temp.id('c', 1)) -> 'chapters') c
           where c ->> 'access' in ('open', 'unlocked')), 4, 'then everyone reads all of it');
select is((select i ->> 'price_credits' from jsonb_array_elements(public.search('Paid Book') -> 'books') i
           where i ->> 'id' = pg_temp.id('c', 1)::text), '0', 'lists show it free');
select pg_temp.as_user(1, 'aal1');
select is(public.author_set_free(pg_temp.id('c', 1), false) ->> 'is_free', 'false', 'and turns it back');
select pg_temp.as_user(9, 'aal1');
select is((select c ->> 'access' from jsonb_array_elements(public.get_reader_state(pg_temp.id('c', 1)) -> 'chapters') c
           where (c ->> 'ord')::int = 2), 'unlocked', 'a reader who paid keeps the chapter');
select is((public.get_book_page(pg_temp.id('c', 1)) ->> 'price')::int, 80, 'and the old price is back');
select pg_temp.as_owner();
select is((select array_agg(action order by id) from public.audit_log where object_id = pg_temp.id('c', 1)::text
           and action like 'book.free%'), array['book.free_on', 'book.free_off'], 'both changes are audited');
update public.books set claim_hold_at = now() where id = pg_temp.id('c', 1);
select pg_temp.as_user(1, 'aal1');
select throws_ok($$select public.author_set_free(pg_temp.id('c', 1), true)$$, 'P0001', null, 'a book under a claim stays as it is');
select pg_temp.as_owner();
update public.books set claim_hold_at = null where id = pg_temp.id('c', 1);
select pg_temp.as_user(3, 'aal1');
select throws_ok($$select public.staff_set_free(pg_temp.id('c', 1), true, 'Promo')$$, '42501', null, 'a Publisher needs two-step');
select pg_temp.as_user(3);
select throws_ok($$select public.staff_set_free(pg_temp.id('c', 1), true, ' ')$$, 'P0001', null, 'and a reason');
select throws_ok($$select public.staff_set_free(pg_temp.id('c', 2), false, 'No')$$, 'P0001', null, 'a classic is always free');
select is(public.staff_set_free(pg_temp.id('c', 1), true, 'Promo') ->> 'is_free', 'true', 'then can make a book free');
select is(public.staff_set_free(pg_temp.id('c', 1), false, 'Promo over') ->> 'is_free', 'false', 'and paid again');

-- ─── Search and Home ────────────────────────────────────────────────────────
select pg_temp.as_user(2, 'aal1');
select is((select jsonb_agg(a -> 'name') from jsonb_array_elements(public.search('zubenathi possible') -> 'authors') a),
  '["Zubenathi Possible"]'::jsonb, 'an author with no live book is found; a suspended one is not');
select is((select (a ->> 'books')::int from jsonb_array_elements(public.search('zubenathi possible') -> 'authors') a), 0,
  'with no books yet');
select is((select count(*)::int from jsonb_array_elements(public.suggest('zubenathi')) s where s ->> 'type' = 'author'), 1,
  'suggestions find them too');
select is((select count(*)::int from jsonb_array_elements(public.search('isabella alden') -> 'books') b
           where b ->> 'title' = 'Tip Lewis' and b ->> 'author_name' = 'Isabella Alden'), 1,
  'a classic is found by its original author');
select is(pg_temp.home_authors(), array['Zuri Writer'], 'Home lists authors with a live book when nobody is picked');
select pg_temp.as_owner();
insert into public.shelf_items (section_id, item_type, item_id, position)
select id, 'author', pg_temp.id('a', 5), 1 from public.home_sections where key = 'authors';
select pg_temp.as_user(2, 'aal1');
select is(pg_temp.home_authors(), array['Zubenathi Possible', 'Zuri Writer'], 'picks come first');
select pg_temp.as_owner();
insert into public.user_blocks (blocker_id, blocked_id) values (pg_temp.id('a', 2), pg_temp.id('a', 1));
select pg_temp.as_user(2, 'aal1');
select is(pg_temp.home_authors(), array['Zubenathi Possible'], 'someone the reader blocked is left out');
select pg_temp.as_owner();
delete from public.user_blocks where blocker_id = pg_temp.id('a', 2);

-- ─── Uploading a classic ────────────────────────────────────────────────────
select pg_temp.as_user(3);
create temp table up on commit drop as
select public.create_revision(jsonb_build_object('source_type', 'epub', 'title', 'New Classic', 'author_id', pg_temp.id('a', 4),
  'original_author', ' Pansy ', 'rights_confirmed', true)) as j;
select pg_temp.as_owner();
grant select on up to public;
select is((select row(is_classic, original_author)::text from public.books where id = (select (j ->> 'book_id')::uuid from up)),
  '(t,Pansy)', 'a book uploaded for Arpedia is a classic with its original author');
select pg_temp.as_user(1, 'aal1');
select is((select original_author from public.books where id =
    (public.create_revision('{"source_type": "epub", "title": "Mine", "original_author": "Someone"}') ->> 'book_id')::uuid),
  null, 'an author cannot name another author on their own book');

-- ─── Publishing alone ───────────────────────────────────────────────────────
select pg_temp.as_owner();
create function pg_temp.ready(p_rev uuid) returns void language sql as $$
  update public.book_revisions set status = 'ready_for_review', sealed_generation = generation, manifest_key = 'm',
    artifact_prefix = 'a', price_credits = 80, preview_percent = 10, preview_cut_para_id = 'p1', draft_step = null
  where id = p_rev
$$;
insert into public.book_revisions (id, book_id, revision_no, status, uploaded_by, base_revision_id, meta, free_through_ord)
values (pg_temp.id('d', 5), pg_temp.id('c', 1), 5, 'draft', pg_temp.id('a', 3), pg_temp.id('d', 1), '{}', 0);
insert into public.chapters (revision_id, chapter_uid, ord, title, words, words_before, pages, price_credits)
select pg_temp.id('d', 5), chapter_uid, ord, title, words, words_before, pages, price_credits
from public.chapters where revision_id = pg_temp.id('d', 1);
select pg_temp.ready(pg_temp.id('d', 5));
select pg_temp.as_user(3);
select throws_ok($$select public.publish_revision(pg_temp.id('d', 5))$$, '42501', null,
  'a Publisher still cannot publish their own upload for a real author');
select pg_temp.as_owner();
delete from public.book_revisions where id = pg_temp.id('d', 5);

-- ─── Arranging a live book ──────────────────────────────────────────────────
-- Chapter 2 is split in two (its second half is a new chapter), chapter 3 now comes before it.
create function pg_temp.arranged(b int) returns jsonb language sql as $$
  select jsonb_build_object('words', 40000, 'pages', 160, 'price_credits', 80, 'preview_percent', 10,
    'preview_cut_para_id', 'p1', 'preview_cut_chapter_uid', '12f0000' || b || '-0000-4000-e000-000000000001',
    'free_through_ord', 0, 'flags', '[]'::jsonb,
    'chapters', (select jsonb_agg(jsonb_build_object('chapter_uid', '12f0000' || b || '-0000-4000-e000-00000000000' || u,
        'ord', o, 'kind', 'chapter', 'title', case u when 0 then 'Opening' else 'Ch ' || u end, 'words', 8000,
        'words_before', o * 8000, 'pages', 32, 'price_credits', p) order by o)
      from (values (0, 0, 0), (1, 1, 20), (3, 2, 20), (2, 3, 20), (9, 4, 20)) v(u, o, p)))
$$;
select pg_temp.as_user(1, 'aal1');
select throws_ok($$select public.open_arrangement(pg_temp.id('d', 6), pg_temp.id('c', 1), pg_temp.id('d', 1),
  pg_temp.id('a', 1), pg_temp.arranged(1))$$, '42501', null, 'only the Worker opens one');
select pg_temp.as_service();
select throws_ok($$select public.open_arrangement(pg_temp.id('d', 6), pg_temp.id('c', 1), pg_temp.id('d', 1),
  pg_temp.id('a', 7), pg_temp.arranged(1))$$, '42501', null, 'not for another author');
select throws_ok($$select public.open_arrangement(pg_temp.id('d', 6), pg_temp.id('c', 1), pg_temp.id('d', 2),
  pg_temp.id('a', 1), pg_temp.arranged(1))$$, '40001', null, 'not on an old copy');
select is(public.open_arrangement(pg_temp.id('d', 6), pg_temp.id('c', 1), pg_temp.id('d', 1), pg_temp.id('a', 1),
  pg_temp.arranged(1), '{"title": "Hijacked"}') ->> 'status', 'draft', 'its author opens one');
select throws_ok($$select public.open_arrangement(pg_temp.id('d', 7), pg_temp.id('c', 1), pg_temp.id('d', 1),
  pg_temp.id('a', 1), pg_temp.arranged(1))$$, '23505', null, 'one at a time');
select pg_temp.as_owner();
select is((select row(status, draft_step, arrangement, generation, manifest_key, meta ->> 'title')::text
           from public.book_revisions where id = pg_temp.id('d', 6)), '(draft,preview,t,0,,"Paid Book")',
  'it starts unsealed, and an author changes only the chapters');
select is((select status::text from public.books where id = pg_temp.id('c', 1)), 'live', 'readers keep the live book');
select is(public._fast_lane_check(pg_temp.id('d', 6)) @> array['no_diff'], true, 'no fast lane before the seal');
insert into public.revision_diffs (revision_id, base_revision_id, inserted_words, deleted_words, changed_pct,
  chapters_added, chapters_removed) values (pg_temp.id('d', 6), pg_temp.id('d', 1), 0, 0, 0, 0, 0);
select ok('arranged' = any (public._fast_lane_check(pg_temp.id('d', 6))), 'nor after it: a person looks at every arrangement');

select pg_temp.as_user(1, 'aal1');
select is(public.submit_revision(pg_temp.id('d', 6)) ->> 'status', 'processing', 'the author sends it in');
select pg_temp.as_owner();
select pg_temp.ready(pg_temp.id('d', 6));
insert into public.paragraph_anchors (revision_id, para_id, chapter_uid, ord, fingerprint)
select pg_temp.id('d', 6), para_id, case para_id when 'b1c2p1' then '12f00001-0000-4000-e000-000000000009'::uuid else chapter_uid end,
  ord, fingerprint from public.paragraph_anchors where revision_id = pg_temp.id('d', 1);
select pg_temp.as_user(3);
select is((select jsonb_object_agg(k, jsonb_array_length(v)) from jsonb_each(public.admin_chapter_changes(pg_temp.id('d', 6)) - 'arrangement') x(k, v)),
  '{"gone": 0, "added": 1, "moved": 2, "renamed": 1}'::jsonb, 'review lists what changed');
select is(public.publish_revision(pg_temp.id('d', 6), null, false) ->> 'status', 'live', 'a Publisher publishes it');
select pg_temp.as_user(9, 'aal1');
select is((select count(*)::int from jsonb_array_elements(public.get_reader_state(pg_temp.id('c', 1)) -> 'chapters') c
           where c ->> 'access' = 'unlocked'), 2, 'a reader who paid for the chapter has both halves');
select pg_temp.as_owner();
select is((select chapter_uid from public.annotations where book_id = pg_temp.id('c', 1)),
  '12f00001-0000-4000-e000-000000000009'::uuid, 'their highlight is listed under its new chapter');
select is((select chapter_uid from public.reading_progress where book_id = pg_temp.id('c', 1) and user_id = pg_temp.id('a', 9)),
  '12f00001-0000-4000-e000-000000000009'::uuid, 'and so is their place');

-- Going back to the revision before the arrangement: whoever paid for the new chapter keeps its text.
insert into public.entitlements (user_id, book_id, scope, chapter_uid, source)
values (pg_temp.id('a', 8), pg_temp.id('c', 1), 'chapter', '12f00001-0000-4000-e000-000000000009', 'chapter');
select public._publish_now(pg_temp.id('d', 1), pg_temp.id('a', 3), false, 'revert');
select is((select count(*)::int from public.entitlements e join public.chapters c on c.chapter_uid = e.chapter_uid
           where e.user_id = pg_temp.id('a', 8) and c.revision_id = pg_temp.id('d', 1)), 1,
  'after a revert they own the chapter that text is in');
select is((select count(*)::int from public.annotations a where a.book_id = pg_temp.id('c', 1) and not exists (
           select 1 from public.chapters c where c.revision_id = pg_temp.id('d', 1) and c.chapter_uid = a.chapter_uid)), 0,
  'and every highlight is in a chapter of that revision');
-- Chapter changes nobody sent can be dropped.
insert into public.book_flags (revision_id, check_key, severity, weight, message, location, source, status)
values (pg_temp.id('d', 1), 'copyright_missing', 'warning', 6, 'No copyright page', '{}', 'worker', 'dismissed');
select pg_temp.as_service();
select public.open_arrangement(pg_temp.id('d', 0), pg_temp.id('c', 1), pg_temp.id('d', 1), pg_temp.id('a', 1),
  pg_temp.arranged(1) || '{"flags": [{"check_key": "copyright_missing", "message": "No copyright page"}]}');
select pg_temp.as_owner();
select is((select string_agg(status::text, ',') from public.book_flags where revision_id = pg_temp.id('d', 0) and check_key = 'copyright_missing'),
  'dismissed', 'a flag staff dismissed stays dismissed');
select pg_temp.as_user(3);
select throws_ok($$select public.discard_arrangement(pg_temp.id('d', 0))$$, 'P0001', 'not_found', 'staff leave an author''s draft alone');
select pg_temp.as_user(1, 'aal1');
select throws_ok($$select public.discard_arrangement(pg_temp.id('d', 1))$$, '23514', null, 'the live revision can''t be discarded');
select lives_ok($$select public.discard_arrangement(pg_temp.id('d', 0))$$, 'the author discards the changes');
select pg_temp.as_owner();
select is((select count(*)::int from public.book_revisions where id = pg_temp.id('d', 0)), 0, 'and the draft is gone');

select pg_temp.as_service();
select is(public.open_arrangement(pg_temp.id('d', 8), pg_temp.id('c', 2), pg_temp.id('d', 2), pg_temp.id('a', 3),
  pg_temp.arranged(2), '{"title": " Tip Lewis and His Lamp ", "original_author": "Isabella Macdonald Alden"}') ->> 'status',
  'draft', 'a Publisher arranges a classic');
select pg_temp.as_user(3);
select lives_ok($$select public.submit_revision(pg_temp.id('d', 8))$$, 'sends it in');
select pg_temp.as_owner();
select pg_temp.ready(pg_temp.id('d', 8));
select pg_temp.as_user(3);
select is(public.publish_revision(pg_temp.id('d', 8), null, false) ->> 'status', 'live', 'and publishes it alone');
select pg_temp.as_owner();
select is((select row(title, original_author)::text from public.books where id = pg_temp.id('c', 2)),
  '("Tip Lewis and His Lamp","Isabella Macdonald Alden")', 'with its new title and author');

-- ─── The authors row back to filling itself ─────────────────────────────────
select pg_temp.as_user(1);
select throws_ok($$select public.clear_shelf((select id from public.home_sections where key = 'authors'))$$,
  '42501', null, 'a reader cannot clear the authors row');
select pg_temp.as_user(3);
select throws_ok($$select public.clear_shelf((select id from public.home_sections where key = 'trending'))$$,
  '22023', null, 'only the authors row can be cleared');
select public.clear_shelf((select id from public.home_sections where key = 'authors'));
select pg_temp.as_owner();
select is((select count(*)::int from public.shelf_items i join public.home_sections h on h.id = i.section_id
           where h.key = 'authors'), 0, 'a Publisher clears every pick');

-- ─── Going back a step while uploading ──────────────────────────────────────
select pg_temp.as_owner();
insert into public.books (id, author_id, title, genres) values (pg_temp.id('c', 7), pg_temp.id('a', 1), 'Frist Draft', '{Fiction}');
insert into public.book_revisions (id, book_id, revision_no, status, draft_step, source_type, uploaded_by, meta)
values (pg_temp.id('d', 9), pg_temp.id('c', 7), 1, 'draft', 'preview', 'docx', pg_temp.id('a', 1), '{"title": "Frist Draft", "language": "en"}');
select pg_temp.as_user(9, 'aal1');
select throws_ok($$select public.author_draft_details(pg_temp.id('d', 9), '{"title": "Mine"}')$$, 'P0001', 'not_found',
  'only the author changes a draft''s details');
select pg_temp.as_user(1, 'aal1');
select throws_ok($$select public.author_draft_details(pg_temp.id('d', 9), '{"title": " "}')$$, '22023', null, 'a title is needed');
select lives_ok($$select public.author_draft_details(pg_temp.id('d', 9),
  '{"title": " First Draft ", "genres": ["Romance", "History"], "original_author": "X"}')$$, 'the author corrects the details');
select throws_ok($$select public.author_draft_details(pg_temp.id('d', 6), '{"title": "Late"}')$$, '23514', null,
  'not once the book was sent');
select pg_temp.as_owner();
select is((select row(b.title, b.genres, b.original_author, r.meta)::text from public.books b join public.book_revisions r on r.book_id = b.id
           where r.id = pg_temp.id('d', 9)),
  row('First Draft'::text, '{Romance,History}'::text[], null::text,
      '{"title": "First Draft", "genres": ["Romance", "History"], "language": "en"}'::jsonb)::text, 'on the draft and the unpublished book');
create temp table told as select count(*) as n from public.notifications;
select pg_temp.as_user(1, 'aal1');
select public.create_revision('{"source_type": "docx", "title": "First Draft", "replace": true}', pg_temp.id('c', 7));
select pg_temp.as_owner();
select is((select row(r.status, (select count(*) from public.send_backs s where s.revision_id = r.id),
                      (select count(*) from public.notifications) - (select n from told))::text
           from public.book_revisions r where r.id = pg_temp.id('d', 9)), '(sent_back,0,0)',
  'replacing your own draft tells nobody it was sent back');
update public.book_revisions set status = 'superseded' where book_id = pg_temp.id('c', 7) and id <> pg_temp.id('d', 9);
update public.book_revisions set status = 'draft' where id = pg_temp.id('d', 9);
select pg_temp.as_service();
select is(public.staff_set_cover(pg_temp.id('d', 9), 'b7000000-0000-4000-8000-000000000001', '{"sha256": "ab", "flags": []}', null,
  pg_temp.id('a', 1)) ->> 'status', 'draft', 'the author swaps the cover of a draft');
select throws_ok($$select public.staff_set_cover(pg_temp.id('d', 9), 'b7000000-0000-4000-8000-000000000002',
  '{"sha256": "ab", "flags": []}', null, pg_temp.id('a', 9))$$, '42501', null, 'another reader can''t');

select * from finish();
rollback;
