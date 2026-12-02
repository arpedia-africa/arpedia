-- Flow 13 rule 22 (spec check 13-14): after Ask for document, the author's upload is recorded on
-- the account under review; nothing else can write it.
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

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
  ('13d00000-0000-4000-a000-000000000001', 'asked@t1314.local'),
  ('13d00000-0000-4000-a000-000000000002', 'notasked@t1314.local'),
  ('13d00000-0000-4000-a000-000000000003', 'verified@t1314.local');
insert into public.author_profiles (user_id, pen_name, legal_name) values
  ('13d00000-0000-4000-a000-000000000001', 'Asked', 'Asked Author'),
  ('13d00000-0000-4000-a000-000000000002', 'Not Asked', 'Not Asked'),
  ('13d00000-0000-4000-a000-000000000003', 'Verified', 'Verified');
insert into public.author_bank_accounts (id, author_id, bank_code, bank_name, account_last4, account_number_enc,
                                         bank_account_name, match_score, status, payouts_resume_at,
                                         document_requested_at) values
  ('13d00000-0000-4000-b000-000000000001', '13d00000-0000-4000-a000-000000000001', '058', 'GTBank', '1234', '\x00',
   'A', 60, 'needs_review', now(), now() - interval '1 day'),
  ('13d00000-0000-4000-b000-000000000002', '13d00000-0000-4000-a000-000000000002', '058', 'GTBank', '5678', '\x00',
   'B', 60, 'needs_review', now(), null),
  ('13d00000-0000-4000-b000-000000000003', '13d00000-0000-4000-a000-000000000003', '058', 'GTBank', '9012', '\x00',
   'C', 95, 'verified', now(), now() - interval '1 day');

select pg_temp.as_user('13d00000-0000-4000-a000-000000000001');
select throws_ok($$ select public.record_id_document('13d00000-0000-4000-a000-000000000001',
  'id-documents/13d00000-0000-4000-a000-000000000001/11111111-2222-4333-8444-555555555555.jpg') $$,
  '42501', null, 'the author cannot record a document directly');
select is((select id_document_uploaded_at from public.author_bank_accounts
           where id = '13d00000-0000-4000-b000-000000000001'), null,
  'the author can read when a document arrived (nothing yet)');
select throws_ok($$ select id_document_key from public.author_bank_accounts $$, '42501', null,
  'but never the file key');

select pg_temp.as_service();
select throws_ok($$ select public.record_id_document('13d00000-0000-4000-a000-000000000001',
  'id-documents/13d00000-0000-4000-a000-000000000002/11111111-2222-4333-8444-555555555555.jpg') $$,
  'P0001', 'bad_key', 'a key under another author is refused');
select throws_ok($$ select public.record_id_document('13d00000-0000-4000-a000-000000000001',
  'statements/13d00000-0000-4000-a000-000000000001/x.pdf') $$,
  'P0001', 'bad_key', 'a key outside id-documents/ is refused');
select throws_ok($$ select public.record_id_document('13d00000-0000-4000-a000-000000000002',
  'id-documents/13d00000-0000-4000-a000-000000000002/11111111-2222-4333-8444-555555555555.png') $$,
  'P0001', 'no_document_requested', 'nobody asked this author for a document');
select throws_ok($$ select public.record_id_document('13d00000-0000-4000-a000-000000000003',
  'id-documents/13d00000-0000-4000-a000-000000000003/11111111-2222-4333-8444-555555555555.pdf') $$,
  'P0001', 'no_document_requested', 'a verified account takes no document');

select is(public.record_id_document('13d00000-0000-4000-a000-000000000001',
  'id-documents/13d00000-0000-4000-a000-000000000001/11111111-2222-4333-8444-555555555555.jpg') ->> 'previous_key',
  null, 'the first upload is recorded');
select is(public.record_id_document('13d00000-0000-4000-a000-000000000001',
  'id-documents/13d00000-0000-4000-a000-000000000001/22222222-2222-4333-8444-555555555555.pdf') ->> 'previous_key',
  'id-documents/13d00000-0000-4000-a000-000000000001/11111111-2222-4333-8444-555555555555.jpg',
  'a second upload replaces it and names the old file');

select pg_temp.as_owner();
select is((select id_document_key from public.author_bank_accounts where id = '13d00000-0000-4000-b000-000000000001'),
  'id-documents/13d00000-0000-4000-a000-000000000001/22222222-2222-4333-8444-555555555555.pdf',
  'staff see the latest file');
select ok((select id_document_uploaded_at is not null from public.author_bank_accounts
           where id = '13d00000-0000-4000-b000-000000000001'), 'with the time it arrived');
select is((select count(*)::int from public.audit_log where action = 'bank_account.document_uploaded'
           and object_id = '13d00000-0000-4000-b000-000000000001'), 2, 'each upload is audited');

select * from finish();
rollback;
