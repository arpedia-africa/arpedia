-- Flow 11 rules 11 and 27: an author's month runs to its last minute in Lagos, whatever its length.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

select is(public._month_end('2026-12-01'), '2027-01-01 00:00+01'::timestamptz, 'December keeps its 31st');
select is(public._month_end('2027-03-15'), '2027-04-01 00:00+01'::timestamptz, 'March keeps its last three days');
select is(public._month_end('2028-02-10'), '2028-03-01 00:00+01'::timestamptz, 'a leap February');
select is((select count(*)::int from generate_series(0, 23) n,
    lateral (select ('2026-01-01'::date + make_interval(months => n))::date as m) x
    where public._month_end(x.m) <> public._month_start((x.m + interval '1 month')::date)), 0,
  'every month ends exactly where the next one starts');
select is(public._month_end(null) > now(), true, 'this month is not over yet');

insert into auth.users (id, email, raw_user_meta_data) values
  ('31e00000-0000-4000-a000-000000000001', 'writer31@test.local', '{"full_name":"Writer End"}'),
  ('31e00000-0000-4000-a000-000000000002', 'reader31@test.local', '{"full_name":"Reader End"}');
insert into public.books (id, author_id, title, status) values
  ('31e00000-0000-4000-b000-000000000001', '31e00000-0000-4000-a000-000000000001', 'Last Day', 'live');
insert into public.credit_ledger (user_id, delta, reason, bucket, created_at) values
  ('31e00000-0000-4000-a000-000000000002', 20, 'top_up', 'topup', '2025-12-01 10:00+01');
insert into public.credit_ledger (user_id, delta, reason, bucket, book_id, author_id, author_earning_kobo, created_at) values
  ('31e00000-0000-4000-a000-000000000002', -5, 'chapter', 'topup', '31e00000-0000-4000-b000-000000000001',
   '31e00000-0000-4000-a000-000000000001', 800, '2025-12-31 20:00+01'),
  ('31e00000-0000-4000-a000-000000000002', -5, 'chapter', 'topup', '31e00000-0000-4000-b000-000000000001',
   '31e00000-0000-4000-a000-000000000001', 900, '2026-01-01 00:00+01');
select is((public._author_month('31e00000-0000-4000-a000-000000000001', '2025-12-01') ->> 'earned_kobo')::int, 800,
  'a chapter read on 31 December counts in December');
select is((public._author_month('31e00000-0000-4000-a000-000000000001', '2026-01-01') ->> 'earned_kobo')::int, 900,
  'and one at midnight counts in January, once');
select * from finish();
rollback;
