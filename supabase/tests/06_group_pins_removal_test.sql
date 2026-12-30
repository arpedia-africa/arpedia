-- Flow 06 rules 24 and 26: a group's owner and moderators remove other people's messages, and
-- everyone in the group gets the pinned words.
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

-- Ola owns the club, Mo moderates, Remi and Bisi are members, Zed runs another club.
insert into auth.users (id, email, raw_user_meta_data) values
  ('61000000-0000-4000-a000-000000000001', 'ola61@test.local', '{"full_name":"Ola Owner"}'),
  ('61000000-0000-4000-a000-000000000002', 'mo61@test.local', '{"full_name":"Mo Mod"}'),
  ('61000000-0000-4000-a000-000000000003', 'remi61@test.local', '{"full_name":"Remi Reader"}'),
  ('61000000-0000-4000-a000-000000000004', 'zed61@test.local', '{"full_name":"Zed Other"}'),
  ('61000000-0000-4000-a000-000000000005', 'bisi61@test.local', '{"full_name":"Bisi Reader"}');
insert into public.groups (id, kind, name, visibility, owner_id) values
  ('61000000-0000-4000-d000-000000000001', 'author', 'Ola Readers', 'public', '61000000-0000-4000-a000-000000000001'),
  ('61000000-0000-4000-d000-000000000002', 'dm', 'Ola and Remi', 'private', '61000000-0000-4000-a000-000000000001'),
  ('61000000-0000-4000-d000-000000000003', 'club', 'Zed Club', 'public', '61000000-0000-4000-a000-000000000004');
insert into public.group_members (group_id, user_id, role) values
  ('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000001', 'owner'),
  ('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000002', 'moderator'),
  ('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000003', 'member'),
  ('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000005', 'member'),
  ('61000000-0000-4000-d000-000000000002', '61000000-0000-4000-a000-000000000001', 'owner'),
  ('61000000-0000-4000-d000-000000000002', '61000000-0000-4000-a000-000000000003', 'member'),
  ('61000000-0000-4000-d000-000000000003', '61000000-0000-4000-a000-000000000004', 'owner')
on conflict (group_id, user_id) do update set role = excluded.role;
insert into public.messages (id, group_id, sender_id, client_id, body) values
  ('61000000-0000-4000-b000-000000000001', '61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000003', gen_random_uuid(), 'Buy my phones'),
  ('61000000-0000-4000-b000-000000000002', '61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000001', gen_random_uuid(), 'Welcome all'),
  ('61000000-0000-4000-b000-000000000003', '61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000003', gen_random_uuid(), 'Best chapter yet'),
  ('61000000-0000-4000-b000-000000000004', '61000000-0000-4000-d000-000000000002', '61000000-0000-4000-a000-000000000003', gen_random_uuid(), 'Private words'),
  ('61000000-0000-4000-b000-000000000005', '61000000-0000-4000-d000-000000000001', '61000000-0000-4000-a000-000000000002', gen_random_uuid(), 'From a moderator');

create function pg_temp.be(n int) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('role', 'authenticated',
    'sub', '61000000-0000-4000-a000-00000000000' || n)::text, true)
$$;
create function pg_temp.del(n int, g int default 1) returns text language sql as $$
  select public.delete_message(('61000000-0000-4000-b000-00000000000' || n)::uuid,
    ('61000000-0000-4000-d000-00000000000' || g)::uuid) ->> 'state'
$$;
set local role authenticated;

-- ─── Who may remove ─────────────────────────────────────────────────────────
select pg_temp.be(5);
select throws_ok($$ select pg_temp.del(1) $$, '42501', 'not_allowed', 'a member can''t remove someone else''s message');
select pg_temp.be(4);
select throws_ok($$ select pg_temp.del(1) $$, '42501', 'not_allowed', 'the owner of another group can''t');
select throws_ok($$ select pg_temp.del(1, 3) $$, '42501', 'not_allowed', 'not even by naming their own group');
select pg_temp.be(2);
select throws_ok($$ select pg_temp.del(2) $$, '42501', 'not_allowed', 'a moderator can''t remove the owner''s message');
select pg_temp.be(1);
select throws_ok($$ select pg_temp.del(4, 2) $$, '42501', 'not_allowed', 'nobody removes the other person''s private message');

-- ─── Pins ───────────────────────────────────────────────────────────────────
select lives_ok($$ select public.pin_message('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-b000-000000000003') $$,
  'the owner pins a reader''s message');
select pg_temp.be(2);
select lives_ok($$ select public.pin_message('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-b000-000000000001') $$,
  'a moderator pins too');
select pg_temp.be(5);
select is((select jsonb_agg(p -> 'body' order by p ->> 'body') from jsonb_array_elements(
    public.get_group('61000000-0000-4000-d000-000000000001') -> 'pinned') p),
  '["Best chapter yet", "Buy my phones"]'::jsonb, 'every member gets the pinned words');
select is(public.get_group('61000000-0000-4000-d000-000000000001') -> 'pinned' -> 0 ->> 'sender_name',
  'Remi Reader', 'with who wrote them');
select isnt(public.block_user('61000000-0000-4000-a000-000000000003'), null, 'Bisi blocks Remi');
select is(public.get_group('61000000-0000-4000-d000-000000000001') -> 'pinned', '[]'::jsonb,
  'pins by someone you blocked stay hidden');

-- ─── Removing ───────────────────────────────────────────────────────────────
select pg_temp.be(2);
select is(pg_temp.del(1), 'removed', 'a moderator removes a reader''s message');
select is(pg_temp.del(1), 'removed', 'twice is fine');
select is(jsonb_array_length(public.get_group('61000000-0000-4000-d000-000000000001') -> 'pinned'), 1,
  'a removed message is no longer pinned');
select is((select m.body from public.get_messages('61000000-0000-4000-d000-000000000001') m
    where m.id = '61000000-0000-4000-b000-000000000001'), null, 'and its words are gone from the chat');
select pg_temp.be(1);
select is(pg_temp.del(5), 'removed', 'the owner removes a moderator''s message');
select is(pg_temp.del(2), 'deleted', 'your own message is deleted, not removed');
select pg_temp.be(3);
select throws_ok($$ select pg_temp.del(1) $$, '42501', 'not_allowed', 'the sender can''t undo the removal');
reset role;
select is((select body from public.message_retained where message_id = '61000000-0000-4000-b000-000000000001'),
  'Buy my phones', 'the text is kept for moderators');
select is((select state::text from public.messages where id = '61000000-0000-4000-b000-000000000004'), 'visible',
  'the private message is untouched');

-- ─── Pins nobody can see never use up the three ─────────────────────────────
insert into public.messages (id, group_id, sender_id, client_id, body)
select ('61000000-0000-4000-b000-00000000001' || n)::uuid, '61000000-0000-4000-d000-000000000001',
       '61000000-0000-4000-a000-000000000003', gen_random_uuid(), 'Pin ' || n from generate_series(1, 4) n;
delete from public.message_pins where group_id = '61000000-0000-4000-d000-000000000001';
select pg_temp.be(1);
select public.pin_message('61000000-0000-4000-d000-000000000001', ('61000000-0000-4000-b000-00000000001' || n)::uuid)
  from generate_series(1, 3) n;
select throws_ok($$ select public.pin_message('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-b000-000000000014') $$,
  '23514', 'pin_limit', 'three at most');
select public._set_content_state('message', '61000000-0000-4000-b000-000000000011', 'removed');
select lives_ok($$ select public.pin_message('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-b000-000000000014') $$,
  'one that staff removed makes room');
select public.block_user('61000000-0000-4000-a000-000000000003');
select is((select jsonb_agg(p -> 'body') from jsonb_array_elements(
    public.get_group('61000000-0000-4000-d000-000000000001') -> 'pinned') p), '[null, null, null]'::jsonb,
  'the owner still gets pins by someone they blocked, without the words');
select lives_ok($$ select public.unpin_message('61000000-0000-4000-d000-000000000001', '61000000-0000-4000-b000-000000000012') $$,
  'and can unpin them');
select * from finish();
rollback;
