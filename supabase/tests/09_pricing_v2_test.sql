-- Flow 09 · Pricing v2: book price rule, the 12 plans and 4 credit packs, the plan check, author
-- earning at ₦11.11 a credit, monthly grants on quarterly and yearly plans, clawback of what was
-- granted, and converting old balances by value.
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

-- ─── Fixtures ───────────────────────────────────────────────────────────────
-- 1 yearly plan reader, 2 author, 3 reader who spends 90 credits, 4 reader with old top-up credits.
insert into auth.users (id, email)
select ('90950000-0000-4000-a000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'u' || n || '@pricingv2.test'
from generate_series(1, 4) n;
insert into public.profiles (id, full_name, is_author)
select ('90950000-0000-4000-a000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'User ' || n, n = 2
from generate_series(1, 4) n
on conflict (id) do update set full_name = excluded.full_name, is_author = excluded.is_author;

-- ─── Book price: floor(pages × 0.9 × 0.4), at least 1 ───────────────────────
select is(public._book_price(35, public._rules()), 12, '35 pages cost 12 credits');
select is(public._book_price(69, public._rules()), 24, '69 pages cost 24 credits');
select is(public._book_price(70, public._rules()), 25, '70 pages cost 25 credits');
select is(public._book_price(139, public._rules()), 50, '139 pages cost 50 credits');
select is(public._book_price(208, public._rules()), 74, '208 pages cost 74 credits');
select is(public._book_price(250, public._rules()), 90, '250 pages cost 90 credits');
select is(public._book_price(1, public._rules()), 1, 'one page costs at least 1 credit');
select is(public._book_price(0, public._rules()), 1, 'no pages still cost at least 1 credit');

-- ─── Rules ──────────────────────────────────────────────────────────────────
select is((select (public._rules() ->> 'credit_value_kobo') || '/' || (public._rules() ->> 'author_rate_kobo')
                  || '/' || (public._rules() ->> 'store_fee_pct')), '2000/1111.11/30',
  'a credit is ₦20, authors earn 1111.11 kobo, stores take 30%');

-- ─── Plans ──────────────────────────────────────────────────────────────────
select is((select count(*)::int from public.plans where active), 12, 'twelve plans are on sale');
select results_eq($$select code, price_web_kobo, price_play_kobo from public.plans where active order by sort$$,
  $$values ('mini_monthly', 52500::bigint, 52500::bigint), ('mini_quarterly', 150000, 150000),
           ('mini_yearly', 567000, 567000), ('starter_monthly', 105000, 105000),
           ('starter_quarterly', 300000, 300000), ('starter_yearly', 1134000, 1134000),
           ('standard_monthly', 300000, 300000), ('standard_quarterly', 855000, 855000),
           ('standard_yearly', 3240000, 3240000), ('avid_monthly', 600000, 600000),
           ('avid_quarterly', 1710000, 1710000), ('avid_yearly', 6480000, 6480000)$$,
  'each plan has its price (quarterly 5% off to the nearest ₦50, yearly 10% off)');
select results_eq($$select tier, credits from public.plans where active and period = 'monthly' order by sort$$,
  $$values ('mini', 25), ('starter', 50), ('standard', 150), ('avid', 300)$$, 'credits a month: 25, 50, 150, 300');
select is((select count(*)::int from public.plans where active and credits <> case tier
             when 'mini' then 25 when 'starter' then 50 when 'standard' then 150 else 300 end),
  0, 'quarterly and yearly plans carry the same credits per month');
select results_eq($$select code from public.plans where active and badge = 'Most popular' order by sort$$,
  $$values ('standard_monthly'), ('standard_quarterly'), ('standard_yearly')$$, 'Standard plans are Most popular');
select is((select count(*)::int from public.plans where active and badge is not null and tier <> 'standard'), 0,
  'no other plan has a badge');
select is((select count(*)::int from public.plans where code in ('monthly', 'quarterly', 'yearly') and active), 0,
  'the old plans are off sale (kept for history)');
select is((public._plan('standard_yearly') ->> 'period_credits')::int, 150 * 12,
  'a yearly plan counts 12 months of credits for the plan check');

-- ─── Credit packs ───────────────────────────────────────────────────────────
select results_eq($$select code, credits, price_kobo from public.topup_products where active order by credits$$,
  $$values ('credits_25', 25, 50000::bigint), ('credits_50', 50, 100000), ('credits_150', 150, 300000),
           ('credits_300', 300, 600000)$$, 'four credit packs at ₦20 a credit');
select is((select count(*)::int from public.topup_products where active and code like 'topup\_%'), 0,
  'the old top-ups are off sale');

-- ─── Plan check at a 30% store fee ──────────────────────────────────────────
select is((select count(*)::int from jsonb_array_elements(public._plan_check(public._rules())) x), 28,
  'plan check covers 12 plans × 2 stores and 4 packs');
select is((select bool_and((x ->> 'ok')::boolean) from jsonb_array_elements(public._plan_check(public._rules())) x),
  true, 'every plan and pack clears the author rate at a 30% store fee');
select is((select bool_and((x ->> 'ok')::boolean)
           from jsonb_array_elements(public._plan_check(public._rules() || '{"author_rate_kobo": 1500}')) x),
  false, 'a higher author rate fails the plan check');

-- ─── Config ─────────────────────────────────────────────────────────────────
select is((select concat_ws('|', public._config('tip_presets'), public._config('author_message_cost_credits'),
                            public._config('gift_min_credits'), public._config('avg_book_price_credits'))),
  '[5, 10, 20]|1|2|90', 'tip presets, message cost, gift minimum and average book price');

-- ─── Author earning ─────────────────────────────────────────────────────────
select public._ledger_add('90950000-0000-4000-a000-000000000003', 100, 'top_up', 'topup', gen_random_uuid(),
  'pv2:top3', null, null, null, null);
select public.spend_credits('90950000-0000-4000-a000-000000000003', 90, 'tip', null, null,
  '90950000-0000-4000-a000-000000000002', 'pv2-spend-90');
select is((select sum(author_earning_kobo)::int from public.credit_ledger
           where user_id = '90950000-0000-4000-a000-000000000003' and reason = 'tip'), 100000,
  'a 90-credit book earns the author ₦1,000');
select public.spend_credits('90950000-0000-4000-a000-000000000003', 1, 'tip', null, null,
  '90950000-0000-4000-a000-000000000002', 'pv2-spend-01');
select is((select author_earning_kobo from public.credit_ledger
           where user_id = '90950000-0000-4000-a000-000000000003' and idempotency_key = 'u:90950000-0000-4000-a000-000000000003:pv2-spend-01'),
  1111, 'one credit earns 1111 kobo');

-- ─── Monthly grants on a yearly plan (reader 1) ─────────────────────────────
insert into public.subscriptions (id, user_id, plan_code, status, store, period_end) values
  ('90950000-0000-4000-b000-000000000001', '90950000-0000-4000-a000-000000000001', 'standard_yearly', 'active',
   'play', now() + interval '12 months');
insert into public.transactions (id, user_id, kind, plan_code, subscription_id, store, store_txn_id, gross_kobo,
                                 credits_granted, status)
values ('90950000-0000-4000-f000-000000000001', '90950000-0000-4000-a000-000000000001', 'plan', 'standard_yearly',
        '90950000-0000-4000-b000-000000000001', 'play', 'pv2-y1', 3240000, 150, 'succeeded');
create temp table start_at as select date_trunc('second', now()) as at;

select is(public.grant_plan_credits('90950000-0000-4000-a000-000000000001', '90950000-0000-4000-b000-000000000001',
  'play:pv2-y1', (select at from start_at), (select at from start_at) + interval '12 months'), 150,
  'a yearly plan grants one month (150 credits) on purchase');
select is((select next_grant_at from public.subscriptions where id = '90950000-0000-4000-b000-000000000001'),
  (select at from start_at) + interval '1 month', 'next_grant_at is one month after the period start');

update public.subscriptions set next_grant_at = now() - interval '1 minute'
  where id = '90950000-0000-4000-b000-000000000001';
select ok(public.job_monthly_plan_grants() >= 1, 'the monthly job grants month 2 when it is due');
select is(public._balance('90950000-0000-4000-a000-000000000001'), 300, 'balance: 150 rolled over + 150 new');
select is((select credits_granted from public.transactions where id = '90950000-0000-4000-f000-000000000001'), 300,
  'the purchase counts the credits granted so far');
select is((select next_grant_at from public.subscriptions where id = '90950000-0000-4000-b000-000000000001'),
  (select at from start_at) + interval '2 months', 'month 3 is scheduled');
select is(public.job_monthly_plan_grants(), 0, 'running the job again grants nothing');
select is((select count(*)::int from public.credit_ledger
           where user_id = '90950000-0000-4000-a000-000000000001' and reason = 'plan_grant'), 2,
  'two plan grants in the ledger');

-- The period ends: the schedule stops without a grant.
update public.subscriptions set next_grant_at = now() - interval '1 minute', period_end = now() - interval '1 day'
  where id = '90950000-0000-4000-b000-000000000001';
select is(public.job_monthly_plan_grants(), 0, 'nothing is granted after the period end');
select is((select next_grant_at from public.subscriptions where id = '90950000-0000-4000-b000-000000000001'), null,
  'the schedule stops (next_grant_at is null)');

-- ─── Clawback takes only what was granted ───────────────────────────────────
select public.spend_credits('90950000-0000-4000-a000-000000000001', 100, 'tip', null, null, null, 'pv2-spend-100');
select is(public.clawback_purchase('90950000-0000-4000-f000-000000000001', 'Refund test', false),
  '{"removed": 200, "not_recoverable": 100}'::jsonb, 'clawback removes what is left of the 300 granted, no more');

-- ─── Converting old balances by value ───────────────────────────────────────
select public._ledger_add('90950000-0000-4000-a000-000000000004', 300, 'top_up', 'topup', gen_random_uuid(),
  'pv2:old4', null, null, null, null);
select ok(public.convert_balances_v2() >= 1, 'the conversion runs');
select is(public._balance('90950000-0000-4000-a000-000000000004'), 45, '300 old credits (₦900) become 45 (₦900)');
select public.convert_balances_v2();
select is((select count(*)::int from public.credit_ledger
           where user_id = '90950000-0000-4000-a000-000000000004' and idempotency_key like 'convert\_v2:%'), 1,
  'running it twice leaves one convert row');

select * from finish();
rollback;
