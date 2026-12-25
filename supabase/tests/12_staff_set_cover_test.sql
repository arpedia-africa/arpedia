-- Flow 12 rule 41: staff add or replace the cover of a revision still in the pipeline.
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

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

insert into auth.users (id, email) values
  ('12c00000-0000-4000-a000-000000000001', 'author@t12c.local'),
  ('12c00000-0000-4000-a000-000000000002', 'pub@t12c.local'),
  ('12c00000-0000-4000-a000-000000000003', 'mod@t12c.local');
insert into public.profiles (id, full_name, is_author) values
  ('12c00000-0000-4000-a000-000000000001', 'Author', true),
  ('12c00000-0000-4000-a000-000000000002', 'Publisher', false),
  ('12c00000-0000-4000-a000-000000000003', 'Moderator', false)
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.staff_roles (user_id, role) values
  ('12c00000-0000-4000-a000-000000000002', 'publisher'),
  ('12c00000-0000-4000-a000-000000000003', 'moderator');

-- Book n, revision n: 1 in review with no cover, 2 needs fixes with a small cover, 3 processing,
-- 4 scheduled, 5 a draft with no files, 6 with the desk, 7 live, 8 an update of 7 in review.
insert into public.books (id, author_id, title, genres, status)
select ('12c00000-0000-4000-c000-00000000000' || n)::uuid, '12c00000-0000-4000-a000-000000000001', 'Book ' || n,
       '{Fiction}', (case n when 7 then 'live' when 4 then 'scheduled' else 'draft' end)::public.book_status
from generate_series(1, 7) n;
insert into public.book_revisions (id, book_id, revision_no, status, draft_step, cover_key, cover_sha256,
                                   published_at, base_revision_id)
select ('12c00000-0000-4000-d000-00000000000' || n)::uuid,
       ('12c00000-0000-4000-c000-00000000000' || least(n, 7))::uuid, case when n = 8 then 2 else 1 end,
       s::public.revision_status, d::public.draft_step,
       'src/12c00000-0000-4000-d000-00000000000' || n || '/cover', case when n > 1 then 'old' end,
       case when n = 7 then now() end,
       case when n = 8 then '12c00000-0000-4000-d000-000000000007'::uuid end
from (values (1, 'ready_for_review', null), (2, 'needs_fixes', null), (3, 'processing', 'checking'),
             (4, 'scheduled', null), (5, 'draft', 'upload'), (6, 'with_desk', null), (7, 'live', null),
             (8, 'ready_for_review', null)) v(n, s, d);
update public.books set current_revision_id = '12c00000-0000-4000-d000-000000000007'
where id = '12c00000-0000-4000-c000-000000000007';
insert into public.book_flags (revision_id, check_key, weight, message) values
  ('12c00000-0000-4000-d000-000000000002', 'cover_too_small', 8, 'Small cover'),
  ('12c00000-0000-4000-d000-000000000002', 'too_short', 5, 'Short book');
insert into public.revision_diffs (revision_id, base_revision_id, author_in_good_standing)
values ('12c00000-0000-4000-d000-000000000008', '12c00000-0000-4000-d000-000000000007', true);

create function pg_temp.set_cover(n int, u text, flags jsonb default '[]', actor int default 2) returns jsonb
language sql as $$
  select public.staff_set_cover(('12c00000-0000-4000-d000-00000000000' || n)::uuid,
    ('12c00000-0000-4000-e000-0000000000' || u)::uuid, jsonb_build_object('sha256', 'new' || u, 'flags', flags),
    ' Author emailed it ', ('12c00000-0000-4000-a000-00000000000' || actor)::uuid)
$$;

select ok(not has_function_privilege('authenticated', 'public.staff_set_cover(uuid, uuid, jsonb, text, uuid)', 'execute')
          and not has_function_privilege('anon', 'public.staff_set_cover(uuid, uuid, jsonb, text, uuid)', 'execute'),
  'only the Worker can call it');
select pg_temp.as_service();
select throws_ok($$ select pg_temp.set_cover(1, 'a1', '[]', 3) $$, '42501', null, 'not for a moderator');
select throws_ok($$ select pg_temp.set_cover(1, 'a1', '[]', 1) $$, '42501', null, 'not for the author');
select throws_ok($$ select pg_temp.set_cover(3, 'a1') $$, '23514', null, 'not while it is processing');
select throws_ok($$ select pg_temp.set_cover(4, 'a1') $$, '23514', null, 'not once it is approved and scheduled');
select throws_ok($$ select pg_temp.set_cover(5, 'a1') $$, '23514', null, 'not before the author has uploaded');
select throws_ok($$ select pg_temp.set_cover(7, 'a1') $$, '23514', null, 'not on the live revision');

select is(pg_temp.set_cover(1, 'a1') ->> 'status', 'ready_for_review', 'a book in review keeps its stage');
select pg_temp.as_owner();
select results_eq(
  $$ select cover_key, cover_sha256 from public.book_revisions where id = '12c00000-0000-4000-d000-000000000001' $$,
  $$ values ('src/12c00000-0000-4000-e000-0000000000a1/cover', 'newa1') $$, 'it points at the new cover');
select results_eq(
  $$ select actor_id, action, summary, reason, before ->> 'cover_key', after ->> 'cover_sha256' from public.audit_log
     where object_id = '12c00000-0000-4000-d000-000000000001' $$,
  $$ values ('12c00000-0000-4000-a000-000000000002'::uuid, 'book.set_cover', 'Added the cover of revision 1',
             'Author emailed it', 'src/12c00000-0000-4000-d000-000000000001/cover', 'newa1') $$,
  'the audit log has who, before, after and the note');

select pg_temp.as_service();
select throws_ok($$ select pg_temp.set_cover(1, 'a1') $$, '23505', null, 'an upload is used once');
select throws_ok($$ select pg_temp.set_cover(2, 'a1') $$, '23505', null, 'and for one book');
select lives_ok($$ select pg_temp.set_cover(2, 'a2',
  '[{"check_key": "cover_aspect", "message": "Odd shape"}]') $$, 'a book that needs fixes');
select pg_temp.as_owner();
select results_eq(
  $$ select check_key, status::text from public.book_flags where revision_id = '12c00000-0000-4000-d000-000000000002'
     order by check_key $$,
  $$ values ('cover_aspect', 'open'), ('cover_too_small', 'fixed'), ('too_short', 'open') $$,
  'the old cover''s flags close, the new one''s open, others stay');
select is((select summary from public.audit_log where object_id = '12c00000-0000-4000-d000-000000000002'),
  'Replaced the cover of revision 1', 'a second cover reads as replaced');
select is((select readiness from public.book_revisions where id = '12c00000-0000-4000-d000-000000000002'),
  public.revision_score('12c00000-0000-4000-d000-000000000002'), 'readiness is scored again');
select pg_temp.as_service();
select lives_ok($$ select pg_temp.set_cover(6, 'a6') $$, 'a book with the desk');

select lives_ok($$ select pg_temp.set_cover(8, 'a8') $$, 'an update of a live book in review');
select pg_temp.as_owner();
select is((select cover_changed from public.revision_diffs where revision_id = '12c00000-0000-4000-d000-000000000008'),
  true, 'the reviewer is told the cover changed');
select is((select cover_sha256 from public.book_revisions where id = '12c00000-0000-4000-d000-000000000007'), 'old',
  'readers keep the live cover');

-- The public route finds a cover by its own id once its revision is released.
select is(public.public_cover_key('12c00000-0000-4000-e000-0000000000a8'), null, 'private until published');
update public.book_revisions set status = 'superseded' where id = '12c00000-0000-4000-d000-000000000007';
update public.book_revisions set status = 'live', published_at = now() where id = '12c00000-0000-4000-d000-000000000008';
select is(public.public_cover_key('12c00000-0000-4000-e000-0000000000a8'),
  'src/12c00000-0000-4000-e000-0000000000a8/cover', 'public by the cover''s id');
select is(public.public_cover_key('12c00000-0000-4000-d000-000000000008'),
  'src/12c00000-0000-4000-e000-0000000000a8/cover', 'and by the revision''s id');
select is(public.public_cover_key('12c00000-0000-4000-d000-000000000001'), null, 'a book in review stays private');

select * from finish();
rollback;
