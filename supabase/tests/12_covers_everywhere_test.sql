-- Covers in every app list: the reads that lacked `cover_key`, and an author's own covers.
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

create function pg_temp.as_user(p uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
end $$;
create function pg_temp.as_owner() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '', true);
  perform set_config('role', 'postgres', true);
end $$;
create function pg_temp.as_role(p text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('role', p)::text, true);
  perform set_config('role', p, true);
end $$;

insert into auth.users (id, email) values
  ('12e00000-0000-4000-a000-000000000001', 'author@t12e.local'),
  ('12e00000-0000-4000-a000-000000000002', 'reader@t12e.local');
insert into public.profiles (id, full_name, is_author) values
  ('12e00000-0000-4000-a000-000000000001', 'Author', true),
  ('12e00000-0000-4000-a000-000000000002', 'Reader', false)
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;

-- Only this test's books are live. Book 1 is live with an update in review (its own cover),
-- book 2 is a draft in review, book 3 is live with no cover.
update public.books set status = 'unpublished' where status = 'live';
insert into public.books (id, author_id, title, genres, status)
select ('12e00000-0000-4000-c000-00000000000' || n)::uuid, '12e00000-0000-4000-a000-000000000001', 'Book ' || n,
       '{Fiction}', (case n when 2 then 'draft' else 'live' end)::public.book_status
from generate_series(1, 3) n;
insert into public.book_revisions (id, book_id, revision_no, status, cover_key, cover_sha256, published_at)
values
  ('12e00000-0000-4000-d000-000000000001', '12e00000-0000-4000-c000-000000000001', 1, 'live',
   'src/12e00000-0000-4000-d000-000000000001/cover', repeat('a', 64), now()),
  ('12e00000-0000-4000-d000-000000000004', '12e00000-0000-4000-c000-000000000001', 2, 'ready_for_review',
   'src/12e00000-0000-4000-e000-000000000004/cover', repeat('b', 64), null),
  ('12e00000-0000-4000-d000-000000000002', '12e00000-0000-4000-c000-000000000002', 1, 'ready_for_review',
   'src/12e00000-0000-4000-d000-000000000002/cover', repeat('c', 64), null),
  ('12e00000-0000-4000-d000-000000000003', '12e00000-0000-4000-c000-000000000003', 1, 'live', null, null, now());
update public.books set current_revision_id = '12e00000-0000-4000-d000-000000000001'
where id = '12e00000-0000-4000-c000-000000000001';
update public.books set current_revision_id = '12e00000-0000-4000-d000-000000000003'
where id = '12e00000-0000-4000-c000-000000000003';
insert into public.annotations (client_id, user_id, book_id, kind, color, quote, cfi_range, chapter_uid, revision_id)
select gen_random_uuid(), '12e00000-0000-4000-a000-000000000002', '12e00000-0000-4000-c000-000000000001', 'highlight', 'yellow',
       'A line', 'epubcfi(/6/2)', gen_random_uuid(), '12e00000-0000-4000-d000-000000000001';

select pg_temp.as_user('12e00000-0000-4000-a000-000000000002');
select is(public.get_all_set() -> 'book' ->> 'cover_key', 'src/12e00000-0000-4000-d000-000000000001/cover',
          'all set: the first book carries its live cover');
select is((select x ->> 'cover_key' from jsonb_array_elements(public.get_onboarding_paywall() -> 'covers') x
           where x ->> 'title' = 'Book 1'), 'src/12e00000-0000-4000-d000-000000000001/cover',
          'paywall: fanned books carry their cover');
select is(jsonb_array_length(public.get_onboarding_paywall() -> 'covers'), 2, 'and a book without one still shows');
select is(public.list_collection('highlight') -> 'groups' -> 0 ->> 'cover_key',
          'src/12e00000-0000-4000-d000-000000000001/cover', 'my highlights: a group carries its cover');
select is((select cover_key from public.get_author_books('12e00000-0000-4000-a000-000000000001') where title = 'Book 1'),
          'src/12e00000-0000-4000-d000-000000000001/cover', 'author page: the live cover, not the one in review');
select is((select count(*)::int from public.get_author_books('12e00000-0000-4000-a000-000000000001')), 2,
          'author page: live books only');
select throws_ok($$select public.own_cover_key(gen_random_uuid(), gen_random_uuid())$$, '42501', null,
                 'readers cannot call own_cover_key');

select pg_temp.as_user('12e00000-0000-4000-a000-000000000001');
select is((select x ->> 'cover_key' from jsonb_array_elements(public.studio_books()) x where x ->> 'title' = 'Book 1'),
          'src/12e00000-0000-4000-e000-000000000004/cover', 'studio: the newest cover');
select is((select x ->> 'cover_key' from jsonb_array_elements(public.studio_books()) x where x ->> 'title' = 'Book 2'),
          'src/12e00000-0000-4000-d000-000000000002/cover', 'studio: a book not out yet has its cover');

select pg_temp.as_role('anon');
select throws_ok($$select * from public.get_author_books(gen_random_uuid())$$, '42501', null,
                 'signed-out callers cannot list author books');

select pg_temp.as_role('service_role');
select is(public.own_cover_key('12e00000-0000-4000-d000-000000000002', '12e00000-0000-4000-a000-000000000001'),
          'src/12e00000-0000-4000-d000-000000000002/cover', 'an author sees the cover of a book in review');
select is(public.own_cover_key('12e00000-0000-4000-e000-000000000004', '12e00000-0000-4000-a000-000000000001'),
          'src/12e00000-0000-4000-e000-000000000004/cover', 'also by the id of a cover staff uploaded');
select is(public.own_cover_key('12e00000-0000-4000-d000-000000000002', '12e00000-0000-4000-a000-000000000002'), null,
          'nobody else does');
select is(public.own_cover_key('12e00000-0000-4000-d000-000000000003', '12e00000-0000-4000-a000-000000000001'), null,
          'null for a revision without a cover');
select is(public.public_cover_key('12e00000-0000-4000-d000-000000000002'), null,
          'the public route still hides a book in review');
select is((select count(*)::int from public.get_author_books('12e00000-0000-4000-a000-000000000001')), 0,
          'no author books without a signed-in reader');
select ok(has_function_privilege('authenticated', 'public.studio_books()', 'execute')
          and has_function_privilege('authenticated', 'public.list_collection(text, text, text, integer)', 'execute'),
          'the app keeps its access to the changed reads');

select pg_temp.as_owner();
update public.book_revisions set cover_sha256 = null where id = '12e00000-0000-4000-d000-000000000004';
select pg_temp.as_user('12e00000-0000-4000-a000-000000000001');
select is((select x ->> 'cover_key' from jsonb_array_elements(public.studio_books()) x where x ->> 'title' = 'Book 1'),
          'src/12e00000-0000-4000-d000-000000000001/cover', 'studio: the live cover until the new file arrives');

select * from finish();
rollback;
