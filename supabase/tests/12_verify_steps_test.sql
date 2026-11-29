-- Flow 11 rule 18 (spec check 11-10): the verify Worker marks each stage in the revision's steps,
-- which get_revision_status returns to the processing screen. Old runs change nothing.
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

insert into auth.users (id, email) values ('12e00000-0000-4000-a000-000000000001', 'a@t12e.local');
insert into public.profiles (id, full_name, is_author) values ('12e00000-0000-4000-a000-000000000001', 'Author', true)
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.books (id, author_id, title, genres, status) values
  ('12e00000-0000-4000-c000-000000000001', '12e00000-0000-4000-a000-000000000001', 'Steps Book', '{Fiction}', 'draft');
insert into public.book_revisions (id, book_id, revision_no, status, draft_step, generation, steps) values
  ('12e00000-0000-4000-d000-000000000001', '12e00000-0000-4000-c000-000000000001', 1, 'processing', 'checking', 2,
   jsonb_build_object('received', now()));

select throws_ok($$select public.mark_revision_steps('12e00000-0000-4000-d000-000000000001', 2, '{file_read}')$$,
  '42501', null, 'only the Worker (service role) marks steps');

select set_config('role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select ok(public.mark_revision_steps('12e00000-0000-4000-d000-000000000001', 2, '{file_read}'), 'the Worker marks a step');
select ok(public.mark_revision_steps('12e00000-0000-4000-d000-000000000001', 2, '{text_cleaned,chapters_found}'),
  'and several at once');
select ok(not public.mark_revision_steps('12e00000-0000-4000-d000-000000000001', 1, '{preview_built}'),
  'an old generation is ignored');
select throws_ok($$select public.mark_revision_steps('12e00000-0000-4000-d000-000000000001', 2, '{approved}')$$,
  '22023', null, 'an unknown step is refused');
select set_config('role', 'postgres', true);
select set_config('request.jwt.claims', '', true);
select is((select array(select jsonb_object_keys(steps) order by 1) from public.book_revisions
           where id = '12e00000-0000-4000-d000-000000000001'),
  array['chapters_found', 'file_read', 'received', 'text_cleaned'], 'the steps so far, and nothing from the old run');

update public.book_revisions set status = 'draft', draft_step = 'chapters' where id = '12e00000-0000-4000-d000-000000000001';
select set_config('role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select ok(not public.mark_revision_steps('12e00000-0000-4000-d000-000000000001', 2, '{screened}'),
  'a revision that left processing is left alone');
select set_config('role', 'postgres', true);
select ok((select not (steps ? 'screened') from public.book_revisions where id = '12e00000-0000-4000-d000-000000000001'),
  'so no late step lands on it');

select * from finish();
rollback;
