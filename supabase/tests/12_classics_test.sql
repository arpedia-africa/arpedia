-- Arpedia Classics: the house author, moving a book in and out, and what readers get.
begin;
create extension if not exists pgtap with schema extensions;
select plan(23);

create function pg_temp.as_user(p uuid, p_aal text default 'aal2') returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', p, 'role', 'authenticated', 'aal', p_aal, 'amr', json_build_array(json_build_object(
      'method', case p_aal when 'aal2' then 'totp' else 'password' end,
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
create function pg_temp.classics() returns jsonb language sql as $$
  select s -> 'items' from jsonb_array_elements(public.get_home() -> 'sections') s where s ->> 'key' = 'classics'
$$;

-- 1 author, 2 reader, 3 publisher, 4 house.
insert into auth.users (id, email)
select ('12c00000-0000-4000-a000-00000000000' || n)::uuid, 'u' || n || '@t12c.local' from generate_series(1, 4) n;
insert into public.profiles (id, full_name, is_author)
select ('12c00000-0000-4000-a000-00000000000' || n)::uuid, (array['Uploader', 'Reader', 'Publisher', 'x'])[n], n = 1
from generate_series(1, 4) n
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.staff_roles (user_id, role, active)
values ('12c00000-0000-4000-a000-000000000003', 'publisher', true);

update public.books set status = 'unpublished' where status = 'live';
insert into public.books (id, author_id, title, genres, status)
select ('12c00000-0000-4000-c000-00000000000' || n)::uuid, '12c00000-0000-4000-a000-000000000001', 'Book ' || n,
       '{Fiction}', case when n = 3 then 'draft' else 'live' end::public.book_status
from generate_series(1, 3) n;
insert into public.book_revisions (id, book_id, revision_no, status, words, pages, price_credits, preview_percent,
  free_through_ord, cover_key, published_at)
select ('12c00000-0000-4000-d000-00000000000' || n)::uuid, ('12c00000-0000-4000-c000-00000000000' || n)::uuid, 1,
       case when n = 3 then 'draft' else 'live' end::public.revision_status, 50000, 200, 100, 10, 0,
       'src/12c00000-0000-4000-d000-00000000000' || n || '/cover', now() - make_interval(days => n)
from generate_series(1, 3) n;
update public.books b set current_revision_id = r.id from public.book_revisions r
where r.book_id = b.id and b.id::text like '12c00000%' and b.status = 'live';

select is((select array_agg(key order by position) from public.home_sections where key in ('new_arrivals', 'classics', 'top10')),
  array['new_arrivals', 'classics', 'top10'], 'Classics sits between New arrivals and Top 10');

select pg_temp.as_service();
select throws_ok($$select public.staff_set_classic('12c00000-0000-4000-c000-000000000001', true, '12c00000-0000-4000-a000-000000000003')$$,
  '23514', null, 'nothing moves before the house author exists');
select lives_ok($$select public.make_house_author('12c00000-0000-4000-a000-000000000004', 'Arpedia', 'Classics.')$$,
  'the house author is set up');
select throws_ok($$select public.make_house_author('12c00000-0000-4000-a000-000000000002', 'Second')$$,
  '23505', null, 'there is only one');
select throws_ok($$select public.staff_set_classic('12c00000-0000-4000-c000-000000000001', true, '12c00000-0000-4000-a000-000000000002')$$,
  '42501', null, 'the service role cannot act for someone who is not staff');

select pg_temp.as_user('12c00000-0000-4000-a000-000000000001');
select throws_ok($$select public.staff_set_classic('12c00000-0000-4000-c000-000000000001', true)$$,
  '42501', null, 'an author cannot move a book');
select throws_ok($$select public.make_house_author('12c00000-0000-4000-a000-000000000001', 'Me')$$,
  '42501', null, 'nobody signed in can become the house author');
select pg_temp.as_user('12c00000-0000-4000-a000-000000000003', 'aal1');
select throws_ok($$select public.staff_set_classic('12c00000-0000-4000-c000-000000000001', true)$$,
  '42501', null, 'a Publisher needs two-step');

select pg_temp.as_service();
select is(public.staff_set_classic('12c00000-0000-4000-c000-000000000001', true, '12c00000-0000-4000-a000-000000000003') ->> 'author_id',
  '12c00000-0000-4000-a000-000000000004', 'a classic belongs to the house author');
select is(public.staff_set_classic('12c00000-0000-4000-c000-000000000001', true, '12c00000-0000-4000-a000-000000000003') ->> 'is_classic',
  'true', 'moving it twice changes nothing');
select lives_ok($$select public.staff_set_classic('12c00000-0000-4000-c000-000000000003', true, '12c00000-0000-4000-a000-000000000003')$$,
  'a book still in the pipeline can be marked too');
select pg_temp.as_owner();
select is((select count(*)::int from public.audit_log where action = 'book.classic_on'
           and actor_id = '12c00000-0000-4000-a000-000000000003'), 2, 'each move is audited once');

select pg_temp.as_user('12c00000-0000-4000-a000-000000000002', 'aal1');
select is(jsonb_array_length(pg_temp.classics()), 1, 'Home lists live classics only');
select is(pg_temp.classics() -> 0 ->> 'author_name', 'Arpedia', 'under Arpedia');
select is((select jsonb_array_length(s -> 'items') from jsonb_array_elements(public.get_home() -> 'sections') s
           where s ->> 'key' = 'new_arrivals'), 2, 'and it stays in New arrivals');
select is(public.get_classics(), jsonb_build_object('author_id', '12c00000-0000-4000-a000-000000000004',
  'covers', jsonb_build_array('src/12c00000-0000-4000-d000-000000000001/cover')), 'the app gets the covers to tag');
select is(public.get_author_profile('12c00000-0000-4000-a000-000000000004') #>> '{message,available}', 'false',
  'Arpedia takes no messages');
select is((public.get_author_profile('12c00000-0000-4000-a000-000000000004') ->> 'book_count')::int, 1,
  'its author page counts the classics');
select is((public.get_author_profile('12c00000-0000-4000-a000-000000000001') ->> 'book_count')::int, 1,
  'and the uploader keeps the rest');

select pg_temp.as_user('12c00000-0000-4000-a000-000000000003');
select is(public.staff_set_classic('12c00000-0000-4000-c000-000000000002', true) ->> 'is_classic', 'true',
  'a Publisher with two-step does it from the console');

select pg_temp.as_service();
select is(public.staff_set_classic('12c00000-0000-4000-c000-000000000001', false, '12c00000-0000-4000-a000-000000000003') ->> 'author_id',
  '12c00000-0000-4000-a000-000000000001', 'taken out, the book goes back to its author');
select pg_temp.as_owner();
select is((select classic_from from public.books where id = '12c00000-0000-4000-c000-000000000001'), null,
  'with nothing left over');
select set_config('role', 'anon', true);
select throws_ok($$select public.get_classics()$$, '42501', null, 'signed-out visitors cannot call it');

select * from finish();
rollback;
