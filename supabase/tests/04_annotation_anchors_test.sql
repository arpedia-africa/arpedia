-- Flow 04 · spec check 04-10 (server half, rules 41 and 44): a re-anchored annotation keeps its
-- new revision, durable anchor, quote and "moved"; an edit without anchor keys keeps the stored one.
begin;
create extension if not exists pgtap with schema extensions;
select plan(10);

insert into auth.users (id, email)
select ('40440000-0000-4000-a000-00000000000' || n)::uuid, 'u' || n || '@flow04a.test' from generate_series(1, 2) n;
insert into public.profiles (id, full_name, is_author)
select ('40440000-0000-4000-a000-00000000000' || n)::uuid, 'User ' || n, n = 2 from generate_series(1, 2) n
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;

insert into public.books (id, author_id, title, genres, status) values
  ('40440000-0000-4000-c000-000000000001', '40440000-0000-4000-a000-000000000002', 'Anchor Book', '{Fiction}', 'live'),
  ('40440000-0000-4000-c000-000000000002', '40440000-0000-4000-a000-000000000002', 'Other Book', '{Fiction}', 'live');
-- Revision 1 is the one the highlight was made on; revision 2 is the book's live one now.
insert into public.book_revisions (id, book_id, revision_no, status, words, pages, price_credits, preview_percent,
  free_through_ord, preview_cut_para_id, preview_cut_chapter_uid)
values
  ('40440000-0000-4000-d000-000000000001', '40440000-0000-4000-c000-000000000001', 1, 'superseded', 1000, 4, 2,
   10, 0, 'c0p1', '40440000-0000-4000-e000-000000000000'),
  ('40440000-0000-4000-d000-000000000002', '40440000-0000-4000-c000-000000000001', 2, 'live', 1000, 4, 2,
   10, 0, 'c0p1', '40440000-0000-4000-e000-000000000000'),
  ('40440000-0000-4000-d000-000000000003', '40440000-0000-4000-c000-000000000002', 1, 'live', 1000, 4, 2,
   10, 0, 'c0p1', '40440000-0000-4000-e000-000000000000');
update public.books set current_revision_id = '40440000-0000-4000-d000-000000000002'
where id = '40440000-0000-4000-c000-000000000001';
update public.books set current_revision_id = '40440000-0000-4000-d000-000000000003'
where id = '40440000-0000-4000-c000-000000000002';
insert into public.chapters (revision_id, chapter_uid, ord, title, words, words_before, pages, price_credits)
select r, '40440000-0000-4000-e000-000000000000', 0, 'One', 1000, 0, 4, 0
from unnest(array['40440000-0000-4000-d000-000000000001', '40440000-0000-4000-d000-000000000002',
                  '40440000-0000-4000-d000-000000000003']::uuid[]) r;
insert into public.paragraph_anchors (revision_id, para_id, chapter_uid, ord, fingerprint, words, words_before)
select r, p, '40440000-0000-4000-e000-000000000000', o, p, 500, o * 500
from unnest(array['40440000-0000-4000-d000-000000000001', '40440000-0000-4000-d000-000000000002',
                  '40440000-0000-4000-d000-000000000003']::uuid[]) r,
     (values ('c0p0', 0), ('c0p1', 1)) v(p, o);

create function pg_temp.item(p_extra jsonb, p_at timestamptz default now()) returns jsonb
language sql as $$
  select jsonb_build_array(jsonb_build_object(
    'client_id', '40440000-0000-4000-f000-000000000001', 'book_id', '40440000-0000-4000-c000-000000000001',
    'kind', 'highlight', 'color', 'yellow', 'cfi_range', 'epubcfi(/6/4!/4/2,/1:3,/1:20)',
    'updated_at', p_at) || p_extra)
$$;
grant execute on function pg_temp.item(jsonb, timestamptz) to authenticated;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"40440000-0000-4000-a000-000000000001","role":"authenticated"}', true);

select is(public.upsert_annotations(pg_temp.item(jsonb_build_object(
  'revision_id', '40440000-0000-4000-d000-000000000001', 'chapter_uid', '40440000-0000-4000-e000-000000000000',
  'start_para_id', 'c0p0', 'start_char', 3, 'end_para_id', 'c0p0', 'end_char', 20, 'quote', 'widow in Enugu'),
  now() - interval '3 minutes')) -> 0 ->> 'moved', 'false', 'a new highlight is not moved');

-- The app opens revision 2, finds the quote in the next paragraph and sends the row again.
select is((public.upsert_annotations(pg_temp.item(jsonb_build_object(
  'revision_id', '40440000-0000-4000-d000-000000000002', 'chapter_uid', '40440000-0000-4000-e000-000000000000',
  'start_para_id', 'c0p1', 'start_char', 7,
  'end_para_id', 'c0p1', 'end_char', 21, 'quote', 'widow in Enugu', 'moved', true,
  'cfi_range', 'epubcfi(/6/4!/4/4,/1:7,/1:21)'), now() - interval '2 minutes')) -> 0)
  - array['id', 'client_id', 'book_id', 'kind', 'color', 'note_text', 'visibility', 'shared_group_id', 'deleted',
          'created_at', 'updated_at'],
  jsonb_build_object('revision_id', '40440000-0000-4000-d000-000000000002',
    'chapter_uid', '40440000-0000-4000-e000-000000000000', 'cfi_range', 'epubcfi(/6/4!/4/4,/1:7,/1:21)',
    'start_para_id', 'c0p1', 'start_char', 7, 'end_para_id', 'c0p1', 'end_char', 21,
    'quote', 'widow in Enugu', 'moved', true),
  're-anchoring stores the new revision, anchor and moved');

-- A later colour change sends no anchor keys: the anchor and moved stay.
select is((public.upsert_annotations(pg_temp.item(jsonb_build_object('color', 'green'),
  now() - interval '1 minute')) -> 0)
  - array['id', 'client_id', 'book_id', 'kind', 'note_text', 'visibility', 'shared_group_id', 'deleted',
          'created_at', 'updated_at', 'cfi_range'],
  jsonb_build_object('revision_id', '40440000-0000-4000-d000-000000000002', 'color', 'green',
    'chapter_uid', '40440000-0000-4000-e000-000000000000',
    'start_para_id', 'c0p1', 'start_char', 7, 'end_para_id', 'c0p1', 'end_char', 21,
    'quote', 'widow in Enugu', 'moved', true),
  'an edit without anchor keys keeps the stored anchor');

select is(public.upsert_annotations(pg_temp.item(jsonb_build_object(
  'revision_id', '40440000-0000-4000-d000-000000000001', 'start_para_id', 'c0p0', 'start_char', 0,
  'end_para_id', 'c0p0', 'end_char', 0, 'moved', false), now() - interval '1 hour')) -> 0 ->> 'start_para_id',
  'c0p1', 'an older re-anchor loses (last write wins)');

-- Still found by paragraph id: the app clears moved.
select is(public.upsert_annotations(pg_temp.item(jsonb_build_object('moved', false, 'end_char', 25)))
  -> 0 ->> 'moved', 'false', 'moved can be cleared');
select is((select end_char from public.annotations where client_id = '40440000-0000-4000-f000-000000000001'),
  25, 'and the offset updates on its own');

select is(public.pull_annotations('40440000-0000-4000-c000-000000000001') -> 'items' -> 0 ->> 'revision_id',
  '40440000-0000-4000-d000-000000000002', 'pull returns the re-anchored revision');

select throws_ok($$select public.upsert_annotations(pg_temp.item(jsonb_build_object(
  'revision_id', '40440000-0000-4000-d000-000000000003')))$$, 'P0001', 'bad_batch',
  'a revision of another book is refused');
select throws_ok($$select public.upsert_annotations(jsonb_set(pg_temp.item(jsonb_build_object(
  'revision_id', '40440000-0000-4000-d000-000000000003')), '{0,client_id}',
  '"40440000-0000-4000-f000-000000000002"'))$$, 'P0001', 'bad_batch', 'on a new row too');
select is((select count(*)::int from public.annotations where user_id = '40440000-0000-4000-a000-000000000001'),
  1, 'nothing else was stored');

select * from finish();
rollback;
