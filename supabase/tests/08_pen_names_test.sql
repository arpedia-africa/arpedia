-- An author with a pen name is shown and found by it; an author without one keeps their profile name.
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

create function pg_temp.id(p text, n int) returns uuid language sql immutable as $$
  select ('08e00000-0000-4000-' || p || '000-00000000000' || n)::uuid
$$;
grant execute on all functions in schema pg_temp to public;

-- 1 pen name, 2 no pen name, 3 reader.
insert into auth.users (id, email) select pg_temp.id('a', n), 'u' || n || '@t08e.local' from generate_series(1, 3) n;
insert into public.profiles (id, full_name, is_author)
select pg_temp.id('a', n), (array['Qwentina Realname', 'Plainella Writer', 'Reader'])[n], n < 3 from generate_series(1, 3) n
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.author_profiles (user_id, pen_name, status) values (pg_temp.id('a', 1), 'Zorabelle', 'active')
on conflict (user_id) do update set pen_name = excluded.pen_name, status = excluded.status;

update public.books set status = 'unpublished' where status = 'live';
delete from public.shelf_items where item_type = 'author';
insert into public.books (id, author_id, title, genres, status)
select pg_temp.id('c', n), pg_temp.id('a', n), 'Pen Book ' || n, '{Fiction}', 'live' from generate_series(1, 2) n;
insert into public.book_revisions (id, book_id, revision_no, status, words, pages, price_credits, preview_percent,
  free_through_ord, cover_key, meta, published_at, uploaded_by)
select pg_temp.id('d', n), pg_temp.id('c', n), 1, 'live', 40000, 160, 80, 10, 0, 'src/p' || n || '/cover',
  '{}', now(), pg_temp.id('a', n) from generate_series(1, 2) n;
update public.books b set current_revision_id = pg_temp.id('d', n) from generate_series(1, 2) n
where b.id = pg_temp.id('c', n);

select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.id('a', 3), 'role', 'authenticated', 'aal', 'aal1')::text, true);
set local role authenticated;

select is((select author_name from public.catalog_books where id = pg_temp.id('c', 1)), 'Zorabelle', 'catalog: pen name');
select is((select author_name from public.catalog_books where id = pg_temp.id('c', 2)), 'Plainella Writer',
  'catalog: without a pen name, the profile name');
select is(public.get_book_page(pg_temp.id('c', 1)) #>> '{book,author,name}', 'Zorabelle', 'book page');
select is(public.get_book_about(pg_temp.id('c', 1)) #>> '{author,name}', 'Zorabelle', 'about the book');
select is((select array_agg(i ->> 'name' order by i ->> 'name')
  from jsonb_array_elements(public.get_home() -> 'sections') s, jsonb_array_elements(s -> 'items') i
  where s ->> 'key' = 'authors'), array['Plainella Writer', 'Zorabelle'], 'Home authors row');
select ok(exists (select 1 from jsonb_array_elements(public.suggest('zorabelle')) x
  where x ->> 'type' = 'author' and x ->> 'title' = 'Zorabelle'), 'search finds the pen name');
select ok(exists (select 1 from jsonb_array_elements(public.suggest('zorabelle')) x
  where x ->> 'type' = 'book' and x ->> 'sub' = 'Zorabelle'), 'search by pen name finds the book');
select is(public.suggest('qwentina'), '[]'::jsonb, 'the real name behind a pen name is not searchable');
select ok(exists (select 1 from jsonb_array_elements(public.suggest('plainella')) x
  where x ->> 'type' = 'author' and x ->> 'title' = 'Plainella Writer'), 'an author without a pen name is still found');
select unalike(public.get_home()::text, '%Qwentina%', 'Home never shows the real name');
select unalike(public.get_reader_state(pg_temp.id('c', 1))::text, '%Qwentina%', 'nor does the reader');
select lives_ok($$select public.get_all_set(), public.get_search_home(), public.get_library('reading'), public.get_credits_screen()$$,
  'the other screens still load');

select * from finish();
rollback;
