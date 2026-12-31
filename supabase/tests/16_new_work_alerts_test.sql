-- Flow 16 · rule 40: a book an author sends raises one staff notice when it is routed or goes to the
-- desk; staff uploads, staff fixes and fast-lane updates raise none; the bell lists new applications
-- and books for people who approve books, unless they switched them off.
begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

-- 1 author, 2 publisher, 3 moderator.
insert into auth.users (id, email) values
  ('16b00000-0000-4000-a000-000000000001', 'au@t16b.local'), ('16b00000-0000-4000-a000-000000000002', 'pub@t16b.local'),
  ('16b00000-0000-4000-a000-000000000003', 'mod@t16b.local');
insert into public.profiles (id, full_name, is_author) values
  ('16b00000-0000-4000-a000-000000000001', 'New Writer', true), ('16b00000-0000-4000-a000-000000000002', 'Pub', false),
  ('16b00000-0000-4000-a000-000000000003', 'Mod', false)
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.staff_roles (user_id, role) values
  ('16b00000-0000-4000-a000-000000000002', 'publisher'), ('16b00000-0000-4000-a000-000000000003', 'moderator');
insert into public.books (id, author_id, title, status)
select ('16b00000-0000-4000-c000-00000000000' || n)::uuid, '16b00000-0000-4000-a000-000000000001', 'Book ' || n, 'draft'
from generate_series(1, 5) n;
insert into public.book_revisions (id, book_id, revision_no, status, created_via, uploaded_by) values
  ('16b00000-0000-4000-d000-000000000001', '16b00000-0000-4000-c000-000000000001', 1, 'processing', 'author', '16b00000-0000-4000-a000-000000000001'),
  ('16b00000-0000-4000-d000-000000000002', '16b00000-0000-4000-c000-000000000002', 1, 'draft', 'author', '16b00000-0000-4000-a000-000000000001'),
  ('16b00000-0000-4000-d000-000000000003', '16b00000-0000-4000-c000-000000000003', 1, 'processing', 'staff', '16b00000-0000-4000-a000-000000000002'),
  ('16b00000-0000-4000-d000-000000000004', '16b00000-0000-4000-c000-000000000004', 1, 'processing', 'desk', '16b00000-0000-4000-a000-000000000002'),
  ('16b00000-0000-4000-d000-000000000005', '16b00000-0000-4000-c000-000000000005', 1, 'processing', 'author', '16b00000-0000-4000-a000-000000000001');
delete from pgmq.q_book_notify;

create function pg_temp.sent(n int) returns text language sql security definer as $$
  select string_agg((message ->> 'status') || ' ' || (message ->> 'update'), ',' order by msg_id) from pgmq.q_book_notify
  where message ->> 'kind' = 'book_arrived' and message ->> 'book_id' = '16b00000-0000-4000-c000-00000000000' || n
$$;
create function pg_temp.go(n int, s public.revision_status) returns void language sql as $$
  update public.book_revisions set status = s, routed_at = now() where id = ('16b00000-0000-4000-d000-00000000000' || n)::uuid
$$;

-- ─── The notice ─────────────────────────────────────────────────────────────
select pg_temp.go(1, 'ready_for_review');
select is(pg_temp.sent(1), 'ready_for_review false', 'an author''s book ready for review raises one notice');
select pg_temp.go(1, 'ready_for_review');
select is(pg_temp.sent(1), 'ready_for_review false', 'saving it again raises nothing more');
select pg_temp.go(2, 'with_desk');
select is(pg_temp.sent(2), 'with_desk false', 'a file for the conversion desk raises one');
select pg_temp.go(3, 'ready_for_review');
select is(pg_temp.sent(3), null, 'a staff upload raises none');
select pg_temp.go(4, 'ready_for_review');
select is(pg_temp.sent(4), null, 'nor does a staff upload the desk converted');
select pg_temp.go(5, 'needs_fixes');
select is(pg_temp.sent(5), 'needs_fixes false', 'a book with problems raises one');
select pg_temp.go(5, 'ready_for_review');
select is(pg_temp.sent(5), 'needs_fixes false', 'staff finishing the fixes raise nothing more');
update public.book_revisions set status = 'processing' where id = '16b00000-0000-4000-d000-000000000001';
select pg_temp.go(1, 'live');
select is(pg_temp.sent(1), 'ready_for_review false', 'a fast-lane update goes live without a notice');
select pg_temp.go(1, 'ready_for_review');

-- ─── The bell ───────────────────────────────────────────────────────────────
insert into public.author_applications (id, user_id, status, submitted_at, legal_name, email) values
  ('16b00000-0000-4000-e000-000000000001', '16b00000-0000-4000-a000-000000000001', 'new', now(), 'New Writer', 'au@t16b.local');
create function pg_temp.as_staff(p uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p, 'role', 'authenticated', 'aal', 'aal2',
    'amr', jsonb_build_array(jsonb_build_object('method', 'totp', 'timestamp', extract(epoch from now())::bigint)))::text, true);
end $$;
grant execute on function pg_temp.as_staff(uuid) to authenticated;
create function pg_temp.bell(p_like text) returns text language sql as $$
  select string_agg((e ->> 'title') || ' | ' || (e ->> 'detail') || ' | ' || (e ->> 'href'), ',' order by e ->> 'title')
  from jsonb_array_elements(public.get_staff_alerts() -> 'items') e
  where e ->> 'kind' in ('new_applications', 'new_books') and e ->> 'href' like p_like
$$;
grant execute on function pg_temp.bell(text) to authenticated;

select pg_temp.as_staff('16b00000-0000-4000-a000-000000000002');
select is(pg_temp.bell('/applications/16b%'),
  'New author application: New Writer | Assigned to nobody | /applications/16b00000-0000-4000-e000-000000000001',
  'a publisher sees the new application');
select is(pg_temp.bell('/books/16b00000-0000-4000-c000-000000000005/%'),
  'New book: Book 5 | Ready for review | /books/16b00000-0000-4000-c000-000000000005/review', 'and the new book');
select is(pg_temp.bell('/books/16b00000-0000-4000-c000-000000000003/%'), null, 'but not a staff upload');
select is(public.get_my_account() -> 'alerts' ->> 'new_books', 'true', 'both switches start on');
select lives_ok($$select public.set_my_alert_pref('new_books', false)$$, 'new books can be switched off');
select is(pg_temp.bell('/books/16b%'), null, 'and then the bell leaves them out');
select isnt(pg_temp.bell('/applications/16b%'), null, 'applications stay');
select pg_temp.as_staff('16b00000-0000-4000-a000-000000000003');
select is(pg_temp.bell('%'), null, 'a moderator sees neither');
reset role;

select * from finish();
rollback;
