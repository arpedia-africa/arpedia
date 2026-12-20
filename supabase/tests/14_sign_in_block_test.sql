-- Flow 14 rule 22 (spec check 14-20): the sign-in Worker learns why GoTrue refused a reader, only
-- when the password is right: deleted, suspended (with the end) or banned.
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

insert into auth.users (id, email, encrypted_password) values
  ('14200000-0000-4000-a000-000000000001', 'sus@t1420.local', extensions.crypt('pw-sus', extensions.gen_salt('bf'))),
  ('14200000-0000-4000-a000-000000000002', 'ban@t1420.local', extensions.crypt('pw-ban', extensions.gen_salt('bf'))),
  ('14200000-0000-4000-a000-000000000003', 'gone@t1420.local', extensions.crypt('pw-gone', extensions.gen_salt('bf'))),
  ('14200000-0000-4000-a000-000000000004', 'ok@t1420.local', extensions.crypt('pw-ok', extensions.gen_salt('bf'))),
  ('14200000-0000-4000-a000-000000000005', 'google@t1420.local', null);

insert into public.user_sanctions (user_id, kind, starts_at, ends_at, state) values
  ('14200000-0000-4000-a000-000000000001', 'suspend', now() - interval '1 day', now() + interval '10 days', 'active'),
  ('14200000-0000-4000-a000-000000000001', 'suspend', now() - interval '2 days', now() + interval '29 days', 'active'),
  ('14200000-0000-4000-a000-000000000001', 'suspend', now() - interval '2 days', now() + interval '60 days', 'overturned'),
  ('14200000-0000-4000-a000-000000000001', 'mute', now() - interval '1 day', now() + interval '90 days', 'active'),
  ('14200000-0000-4000-a000-000000000002', 'suspend', now() - interval '1 day', now() + interval '10 days', 'active'),
  ('14200000-0000-4000-a000-000000000002', 'ban', now() - interval '1 hour', null, 'active'),
  ('14200000-0000-4000-a000-000000000004', 'suspend', now() - interval '40 days', now() - interval '10 days', 'active'),
  ('14200000-0000-4000-a000-000000000004', 'mute', now() - interval '1 day', now() + interval '6 days', 'active');
update public.profiles set deleted_at = now() where id = '14200000-0000-4000-a000-000000000003';

select is(public.sign_in_block('Sus@T1420.local ', 'pw-sus') ->> 'reason', 'suspended',
  'the right password on a suspended account hears it is suspended');
select is((public.sign_in_block('sus@t1420.local', 'pw-sus') ->> 'ends_at')::timestamptz::date,
  (now() + interval '29 days')::date, 'with the latest live end (not an overturned one or a mute)');
select is(public.sign_in_block('sus@t1420.local', 'guess'), null, 'a wrong password hears nothing');
select is(public.sign_in_block('nobody@t1420.local', 'pw-sus'), null, 'an unknown email hears nothing');
select is(public.sign_in_block('sus@t1420.local', ''), null, 'an empty password hears nothing');
select is(public.sign_in_block('ban@t1420.local', 'pw-ban'), '{"reason": "banned"}'::jsonb,
  'a ban outranks a suspension and has no end');
select is(public.sign_in_block('gone@t1420.local', 'pw-gone'), '{"reason": "deleted"}'::jsonb,
  'a deleted account hears it was deleted');
select is(public.sign_in_block('ok@t1420.local', 'pw-ok'), null,
  'an ended suspension and a mute do not block sign-in');
select is(public.sign_in_block('google@t1420.local', 'anything'), null,
  'an account with no password always hears nothing');

update public.user_sanctions set state = 'overturned'
where user_id = '14200000-0000-4000-a000-000000000001' and kind = 'suspend';
select is(public.sign_in_block('sus@t1420.local', 'pw-sus'), null, 'an overturned suspension no longer blocks');

select ok(not has_function_privilege('authenticated', 'public.sign_in_block(text, text)', 'execute'),
  'readers can''t call it');
select ok(not has_function_privilege('anon', 'public.sign_in_block(text, text)', 'execute'),
  'nor can anyone signed out');

select * from finish();
rollback;
