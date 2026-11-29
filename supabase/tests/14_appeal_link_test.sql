-- Flow 14 rule 22 (spec check 14-20): a suspended reader can't sign in, so the decision email
-- carries a one-time link that takes the appeal without a session.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

create function pg_temp.as_service() returns void language plpgsql as $$
begin
  perform set_config('role', 'service_role', true);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
end $$;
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

insert into auth.users (id, email) values
  ('14a00000-0000-4000-a000-000000000001', 'sus@t14al.local'),
  ('14a00000-0000-4000-a000-000000000002', 'other@t14al.local'),
  ('14a00000-0000-4000-a000-000000000003', 'old@t14al.local');
insert into public.moderation_actions (id, target_user_id, action, duration_days, reason, created_at) values
  ('14a00000-0000-4000-b000-000000000001', '14a00000-0000-4000-a000-000000000001', 'suspend', 30, 'Spam', now() - interval '1 hour'),
  ('14a00000-0000-4000-b000-000000000002', '14a00000-0000-4000-a000-000000000003', 'suspend', 30, 'Spam', now() - interval '20 days'),
  ('14a00000-0000-4000-b000-000000000003', '14a00000-0000-4000-a000-000000000001', 'keep', null, 'Fine', now());
insert into public.user_sanctions (user_id, kind, starts_at, ends_at, action_id) values
  ('14a00000-0000-4000-a000-000000000001', 'suspend', now() - interval '1 hour', now() + interval '29 days',
   '14a00000-0000-4000-b000-000000000001');

create temp table t (name text primary key, token text);
grant all on t to service_role, authenticated;

select pg_temp.as_user('14a00000-0000-4000-a000-000000000001');
select throws_ok($$ select public.issue_appeal_link('14a00000-0000-4000-a000-000000000001', '14a00000-0000-4000-b000-000000000001') $$,
  '42501', null, 'a reader cannot make a link');
select throws_ok($$ select public._create_appeal_for('14a00000-0000-4000-a000-000000000002', 'content_removal',
  '14a00000-0000-4000-b000-000000000001', 'x') $$, '42501', null, 'nor appeal for someone else');

select pg_temp.as_service();
select is(public.issue_appeal_link('14a00000-0000-4000-a000-000000000002', '14a00000-0000-4000-b000-000000000001'),
  null, 'no link for a decision about someone else');
select is(public.issue_appeal_link('14a00000-0000-4000-a000-000000000003', '14a00000-0000-4000-b000-000000000002'),
  null, 'no link once the 14-day window has closed');
select is(public.issue_appeal_link('14a00000-0000-4000-a000-000000000001', '14a00000-0000-4000-b000-000000000003'),
  null, 'no link for a Keep decision');
insert into t values ('first', public.issue_appeal_link('14a00000-0000-4000-a000-000000000001', '14a00000-0000-4000-b000-000000000001'));
insert into t values ('link', public.issue_appeal_link('14a00000-0000-4000-a000-000000000001', '14a00000-0000-4000-b000-000000000001'));
select ok((select token ~ '^[0-9a-f]{48}$' from t where name = 'link'), 'a 48-hex token for the suspension');
select is((select count(*)::int from public.appeal_links where action_id = '14a00000-0000-4000-b000-000000000001'),
  1, 'a newer email replaces the earlier link');
select ok(not exists (select 1 from public.appeal_links l join t on l.token_hash = t.token), 'only the hash is stored');

select is(public.appeal_link_info((select token from t where name = 'first')) ->> 'state', 'invalid',
  'the replaced link no longer works');
select is(public.appeal_link_info('nothex') ->> 'state', 'invalid', 'a malformed token is invalid');
select is(public.appeal_link_info((select token from t where name = 'link')) - 'ends_at',
  '{"state": "open", "action": "suspend"}'::jsonb, 'the page learns what the decision was');
select is((public.appeal_link_info((select token from t where name = 'link')) ->> 'ends_at')::timestamptz::date,
  (now() + interval '29 days')::date, 'and when the suspension ends');

select throws_ok($$ select public.appeal_by_link((select token from t where name = 'first'), 'Please look again') $$,
  'P0002', 'invalid_link', 'Send refuses a replaced link');
select throws_ok($$ select public.appeal_by_link((select token from t where name = 'link'), '   ') $$,
  '23514', null, 'and an empty appeal');
select lives_ok($$ select public.appeal_by_link((select token from t where name = 'link'), 'It was not spam') $$,
  'the reader appeals without signing in');
select throws_ok($$ select public.appeal_by_link((select token from t where name = 'link'), 'Again') $$,
  '23505', 'link_used', 'the link works once');
select is(public.appeal_link_info((select token from t where name = 'link')) ->> 'state', 'used',
  'and then says the appeal is in');

select pg_temp.as_owner();
select is((select subject_type::text || ':' || user_id::text || ':' || text from public.appeals
           where subject_id = '14a00000-0000-4000-b000-000000000001'),
  'content_removal:14a00000-0000-4000-a000-000000000001:It was not spam',
  'the appeal is the reader''s, about that decision');

select pg_temp.as_user('14a00000-0000-4000-a000-000000000001');
select throws_ok($$ select public.create_appeal('content_removal', '14a00000-0000-4000-b000-000000000001', 'From the app') $$,
  '23505', 'already_appealed', 'the app''s Appeal follows the same rules (one appeal per decision)');

select * from finish();
rollback;
