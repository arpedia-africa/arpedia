-- Flow 08 · spec check 08-14 (server half): Tip from the author profile works for an author with no
-- live book; same presets, note limit, idempotency and earning per credit as flow 03's tip_author.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

-- 1 reader (25 credits), 2 author with no book, 3 suspended author, 4 author who blocked the reader,
-- 5 plain reader (not an author).
insert into auth.users (id, email)
select ('80140000-0000-4000-a000-00000000000' || n)::uuid, 'u' || n || '@flow08t.test' from generate_series(1, 5) n;
insert into public.profiles (id, full_name, is_author)
select ('80140000-0000-4000-a000-00000000000' || n)::uuid, 'User ' || n, n between 2 and 4 from generate_series(1, 5) n
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;
insert into public.author_profiles (user_id, pen_name, status) values
  ('80140000-0000-4000-a000-000000000002', 'Amara', 'active'),
  ('80140000-0000-4000-a000-000000000003', 'Suspended', 'suspended'),
  ('80140000-0000-4000-a000-000000000004', 'Blocker', 'active');
insert into public.user_blocks (blocker_id, blocked_id) values
  ('80140000-0000-4000-a000-000000000004', '80140000-0000-4000-a000-000000000001');
insert into public.credit_ledger (user_id, delta, reason, bucket, idempotency_key) values
  ('80140000-0000-4000-a000-000000000001', 25, 'top_up', 'topup', 't8:g1');

create function pg_temp.as_user(uid text) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true)
$$;
grant execute on function pg_temp.as_user(text) to authenticated;

set local role authenticated;
select pg_temp.as_user('80140000-0000-4000-a000-000000000001');

select is(public.tip_author_profile('80140000-0000-4000-a000-000000000002', 20, '  Keep writing  ', '80140000-0000-4000-f000-000000000001')
  - array['ledger_id', 'tip_id'], '{"spent": 20, "balance": 5, "status": "sent"}'::jsonb,
  'a reader tips an author with no live book');
select is(public.tip_author_profile('80140000-0000-4000-a000-000000000002', 20, 'Keep writing', '80140000-0000-4000-f000-000000000001') ->> 'balance',
  '5', 'the same key replays without charging again');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000002', 30, null, '80140000-0000-4000-f000-000000000002')$$,
  'P0001', 'bad_amount', 'presets only');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000002', 20, repeat('x', 141),
  '80140000-0000-4000-f000-000000000003')$$, 'P0001', 'message_too_long', 'note at most 140 characters');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000003', 20, null, '80140000-0000-4000-f000-000000000004')$$,
  'P0001', 'author_unavailable', 'not a suspended author');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000004', 20, null, '80140000-0000-4000-f000-000000000005')$$,
  'P0001', 'author_unavailable', 'not an author who blocked me');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000005', 20, null, '80140000-0000-4000-f000-000000000006')$$,
  'P0001', 'not_found', 'not someone who is not an author');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000002', 20, null, '80140000-0000-4000-f000-000000000007')$$,
  'P0001', 'insufficient_credits', 'not more than the balance');
select pg_temp.as_user('80140000-0000-4000-a000-000000000002');
select throws_ok($$select public.tip_author_profile('80140000-0000-4000-a000-000000000002', 20, null, '80140000-0000-4000-f000-000000000008')$$,
  'P0001', 'own_book', 'not yourself');

reset role;
select is((select jsonb_build_object('book', book_id, 'credits', credits, 'note', note) from public.tips
           where from_user_id = '80140000-0000-4000-a000-000000000001'),
  '{"book": null, "credits": 20, "note": "Keep writing"}'::jsonb, 'one tips row, no book, note trimmed');
select is((select jsonb_build_object('reason', reason, 'book', book_id, 'author', author_id,
             'kobo', author_earning_kobo) from public.credit_ledger
           where user_id = '80140000-0000-4000-a000-000000000001' and delta < 0),
  jsonb_build_object('reason', 'tip', 'book', null, 'author', '80140000-0000-4000-a000-000000000002',
    'kobo', round(20 * (public._rules() ->> 'author_rate_kobo')::numeric)::int),
  'the ledger row earns the author the usual rate per credit');
select is((select count(*)::int from public.credit_ledger
           where user_id = '80140000-0000-4000-a000-000000000001' and delta < 0), 1, 'charged once');
select is((select message -> 'credits' from pgmq.q_user_notify
           where message ->> 'kind' = 'tip_received'
             and message ->> 'user_id' = '80140000-0000-4000-a000-000000000002'), '20'::jsonb,
  'the author is told (no book on the notice)');
select ok(not has_function_privilege('anon', 'public.tip_author_profile(uuid, integer, text, text)', 'execute'),
  'anon cannot tip');

select * from finish();
rollback;
