-- Flow 09 · Pricing v2 (Dr. Adaeze's plans, Dec 2026; docs/prd/09-credits-plans.md).
--
--   * Four plans (Mini 25, Starter 50, Standard 150, Avid Reader 300 credits a month), each billed
--     monthly, quarterly (5% off, rounded to ₦50) or yearly (10% off). Codes are <tier>_<period>.
--     plans.credits is now credits PER MONTH: quarterly and yearly plans grant them every month
--     (grant_plan_credits grants the first month and sets next_grant_at; job_monthly_plan_grants
--     grants the rest). The three old plans stay for history and are no longer sold.
--   * Credit packs 25/₦500, 50/₦1,000, 150/₦3,000, 300/₦6,000 replace the old top-ups.
--   * Rules: 1 credit = ₦20; book price = floor(pages × (1 − 10% preview) × 0.4), at least 1
--     (250 pages → 90 credits); authors earn 1111.11 kobo (about ₦11.11) per credit, ₦1,000 for a
--     90-credit book; plan check at a 30% store fee. The author rate now has kobo fractions, so every
--     place that read it as an integer reads it as numeric and rounds each ledger row to the kobo.
--   * Message to an author 1 credit, tip presets 5/10/20, gift minimum 2 credits (app_config).
--   * Balances held before this migration are converted by naira value: old credits were ₦3, new
--     ones ₦20, so each bucket becomes round(old × 3 ÷ 20) with one keyed staff_adjust row per bucket.
--   * The new rules apply at once (apply_pricing_rules): live books are repriced, chapters already
--     paid keep their price, staff overrides stay, and the author rate change republishes the
--     Author agreement for authors to accept again.

-- ─── Plans: tier and period ─────────────────────────────────────────────────
alter table public.plans drop constraint plans_code_check;
alter table public.plans
  add column tier text check (tier in ('mini', 'starter', 'standard', 'avid')),
  add column period text check (period in ('monthly', 'quarterly', 'yearly'));
update public.plans set period = code where code in ('monthly', 'quarterly', 'yearly');
comment on column public.plans.credits is 'Credits granted each month (quarterly and yearly plans grant them monthly).';

update public.plans set active = false, badge = null where tier is null;

insert into public.plans (code, name, months, credits, bonus_credits, price_play_kobo, price_web_kobo,
                          play_product_id, badge, sort, tier, period, effective_from)
select t.tier || '_' || p.period, t.name, p.months, t.credits, 0, x.price_kobo, x.price_kobo,
       'arpedia_' || t.tier || '_' || p.period, case when t.tier = 'standard' then 'Most popular' end,
       t.sort * 10 + p.sort, t.tier, p.period, now()
from (values ('mini', 'Mini', 25, 52500, 1), ('starter', 'Starter', 50, 105000, 2),
             ('standard', 'Standard', 150, 300000, 3), ('avid', 'Avid Reader', 300, 600000, 4))
       t(tier, name, credits, monthly_kobo, sort)
cross join (values ('monthly', 1, 1), ('quarterly', 3, 2), ('yearly', 12, 3)) p(period, months, sort)
-- Monthly as is; quarterly 3 months less 5%, to the nearest ₦50; yearly 12 months less 10%.
cross join lateral (select case p.period
    when 'monthly' then t.monthly_kobo
    when 'quarterly' then (round(t.monthly_kobo * 3 * 0.95 / 5000) * 5000)::bigint
    else (t.monthly_kobo * 12 * 0.9)::bigint end as price_kobo) x;

alter table public.plans alter column period set not null;
alter table public.plans add constraint plans_tier_check2 check (active = false or tier is not null);

insert into public.plan_price_versions (plan_code, name, badge, price_web_kobo, credits, bonus_credits,
                                        effective_from, note)
select code, name, badge, price_web_kobo, credits, bonus_credits, now(), 'Pricing v2'
from public.plans where tier is not null;

-- Old plans: no longer sold, but readers already on them keep renewing at the old store price. Their
-- credits are converted by value like balances (old credits were ₦3, new ones ₦20) and, like every
-- plan now, granted each month: Monthly 300 → 45 a month, Quarterly 800 a quarter → 40 a month,
-- Yearly 3,000 a year → 38 a month (456 a year). No badge, so nothing shows them as recommended.
insert into public.plan_price_versions (plan_code, name, badge, price_web_kobo, credits, bonus_credits,
                                        effective_from, note)
select p.code, v.name, null, v.price_web_kobo,
       case p.code when 'monthly' then 45 when 'quarterly' then 40 else 38 end, 0, now(), 'Retired (pricing v2)'
from public.plans p
cross join lateral (select * from public.plan_price_versions pv where pv.plan_code = p.code
                    order by pv.effective_from desc, pv.id desc limit 1) v
where p.tier is null;

-- ─── Credit packs ───────────────────────────────────────────────────────────
update public.topup_products set active = false;
insert into public.topup_products (code, credits, price_kobo, play_product_id) values
  ('credits_25',  25,  50000,  'arpedia_credits_25'),
  ('credits_50',  50,  100000, 'arpedia_credits_50'),
  ('credits_150', 150, 300000, 'arpedia_credits_150'),
  ('credits_300', 300, 600000, 'arpedia_credits_300');

-- ─── Monthly grants on quarterly and yearly plans ───────────────────────────
alter table public.subscriptions
  add column next_grant_at timestamptz,
  add column grant_ref text;
create index subscriptions_next_grant_idx on public.subscriptions (next_grant_at) where next_grant_at is not null;

-- ─── App config: reader-facing amounts ──────────────────────────────────────
insert into public.app_config (key, value) values
  ('avg_book_price_credits', '90'),
  ('tip_presets', '[5, 10, 20]'),
  ('author_message_cost_credits', '1'),
  ('gift_min_credits', '2'),
  ('topup_packs', '[{"credits": 25, "naira": 500}, {"credits": 50, "naira": 1000}, {"credits": 150, "naira": 3000}, {"credits": 300, "naira": 6000}]')
on conflict (key) do update set value = excluded.value;

-- ─── Helpers ────────────────────────────────────────────────────────────────
-- Book price under rules: floor(pages × (1 − preview %) × credits per page), at least 1. The free
-- preview is not charged. Same rule as bookPrice() and priceForPages() in packages/core.
create function public._book_price(p_pages integer, p_rules jsonb) returns integer
language sql immutable set search_path = '' as $$
  select greatest(floor(p_pages * (1 - coalesce((p_rules ->> 'preview_pct')::numeric, 10) / 100)
                        * (p_rules ->> 'credits_per_page')::numeric), 1)::int
$$;
revoke all on function public._book_price(integer, jsonb) from public, anon, authenticated;

-- Stored pages under new rules (scaled when words per page changes), priced by _book_price.
create or replace function public._repriced(p_pages integer, p_old jsonb, p_new jsonb) returns table (pages integer, price integer)
language sql immutable set search_path = '' as $$
  select x.pages, public._book_price(x.pages, p_new)
  from (select case when (p_old ->> 'words_per_page') = (p_new ->> 'words_per_page') then p_pages
                    else ceil(p_pages * (p_old ->> 'words_per_page')::numeric
                              / (p_new ->> 'words_per_page')::numeric)::int end as pages) x
$$;

-- Author earning for credits spent, rounded to the kobo (half away from zero, as round() does).
create function public._author_earning(p_credits integer, p_rules jsonb default null) returns integer
language sql stable security definer set search_path = '' as $$
  select round(p_credits * (coalesce(p_rules, public._rules()) ->> 'author_rate_kobo')::numeric)::int
$$;
revoke all on function public._author_earning(integer, jsonb) from public, anon, authenticated;

-- A plan's values in effect now, plus tier, period and the credits over the whole paid period.
-- total_credits stays the credits of one grant (one month); the rollover cap is one month.
create or replace function public._plan(p_code text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('code', p.code, 'name', v.name, 'months', p.months, 'credits', v.credits,
           'bonus_credits', v.bonus_credits, 'total_credits', v.credits + v.bonus_credits,
           'period_credits', v.credits * p.months + v.bonus_credits,
           'tier', p.tier, 'period', p.period,
           'price_play_kobo', p.price_play_kobo, 'price_web_kobo', v.price_web_kobo,
           'play_product_id', p.play_product_id, 'badge', v.badge, 'active', p.active, 'sort', p.sort)
  from public.plans p
  cross join lateral (select * from public.plan_price_versions pv
                      where pv.plan_code = p.code and pv.effective_from <= now()
                      order by pv.effective_from desc, pv.id desc limit 1) v
  where p.code = p_code
$$;

-- Plan check (rule 26): net per credit over the whole paid period must exceed the author rate.
create or replace function public._plan_check(p_rules jsonb, p_plans jsonb default '{}') returns jsonb
language sql stable security definer set search_path = '' as $$
  with rows as (
    select 'plan' as kind, x.code, s.store,
           case s.store when 'play' then (x.p ->> 'price_play_kobo')::bigint
                        else (x.p ->> 'price_web_kobo')::bigint end as price_kobo,
           (x.p ->> 'period_credits')::int as credits
    from (select pl.code, public._plan(pl.code) || coalesce(p_plans -> pl.code, '{}') as p
          from public.plans pl where pl.active) x0
    cross join lateral (select x0.code, x0.p || jsonb_build_object('period_credits',
      (x0.p ->> 'credits')::int * (x0.p ->> 'months')::int + (x0.p ->> 'bonus_credits')::int) as p) x
    cross join (values ('play'), ('web')) s(store)
    union all
    select 'topup', t.code, 'any', t.price_kobo, t.credits from public.topup_products t where t.active
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', kind, 'code', code, 'store', store, 'price_kobo', price_kobo, 'credits', credits,
           'net_per_credit_kobo', round(price_kobo * (1 - (p_rules ->> 'store_fee_pct')::numeric / 100) / credits, 2),
           'ok', price_kobo * (1 - (p_rules ->> 'store_fee_pct')::numeric / 100) / credits
                 > (p_rules ->> 'author_rate_kobo')::numeric)
         order by kind, code, store), '[]')
  from rows
$$;

-- Rules check: the author rate may have kobo fractions now (1111.11), up to ₦1,000 a credit.
create or replace function public._validate_rules(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  r jsonb := public._rules() || coalesce(p, '{}');
begin
  if (r ->> 'words_per_page')::int not between 100 and 1000
     or (r ->> 'credits_per_page')::numeric not between 0.1 and 5
     or (r ->> 'credit_value_kobo')::int not between 50 and 10000
     or (r ->> 'preview_pct')::numeric not between 5 and 25
     or (r ->> 'split_pages')::int not between 5 and 100
     or (r ->> 'undo_minutes')::int not between 0 and 60
     or (r ->> 'author_rate_kobo')::numeric not between 1 and 100000
     or scale((r ->> 'author_rate_kobo')::numeric) > 2
     or (r ->> 'rollover_cap_plans')::numeric not between 0 and 3
     or (r ->> 'pause_max_months')::int not between 1 and 3
     or (r ->> 'store_fee_pct')::numeric not between 0 and 50
     or jsonb_typeof(r -> 'auto_unlock_default') is distinct from 'boolean'
     or jsonb_typeof(r -> 'pay_as_you_read') is distinct from 'boolean' then
    perform public._raise('bad_rules');
  end if;
  return r;
end $$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- Rule 9: one month of the plan's credits per store transaction; quarterly and yearly plans get the
-- next months from job_monthly_plan_grants. Each grant expires at the next grant (or period end).
create or replace function public.grant_plan_credits(p_user uuid, p_sub uuid, p_txn_ref text, p_period_start timestamptz,
                                          p_period_end timestamptz, p_rollover boolean default true)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := 'plan:' || p_txn_ref;
  v_sub public.subscriptions;
  v_plan jsonb;
  v_credits int;
  v_next timestamptz;
  v_txn uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text));
  if exists (select 1 from public.credit_ledger where idempotency_key = v_key) then
    return 0;
  end if;
  select * into v_sub from public.subscriptions where id = p_sub and user_id = p_user;
  if not found then
    perform public._raise('no_subscription');
  end if;
  v_plan := public._plan(v_sub.plan_code);
  v_credits := (v_plan ->> 'total_credits')::int;
  v_next := case when (v_plan ->> 'months')::int > 1 and p_period_start + interval '1 month' < p_period_end
                 then p_period_start + interval '1 month' end;
  if p_rollover then
    perform public.roll_over(p_user, v_sub.plan_code, v_txn, v_key, coalesce(v_next, p_period_end));
  else
    -- A fresh start after expiry: nothing carries over (rule 21).
    perform public._ledger_add(p_user, -public._bucket(p_user, 'rollover'), 'expiry', 'rollover', v_txn,
      v_key || ':expire_rollover', null, 'plan', v_sub.plan_code, 'Plan ended');
    perform public._ledger_add(p_user, -public._bucket(p_user, 'plan'), 'expiry', 'plan', v_txn,
      v_key || ':expire_plan', null, 'plan', v_sub.plan_code, 'Plan ended');
  end if;
  perform public._ledger_add(p_user, v_credits, 'plan_grant', 'plan', v_txn, v_key, coalesce(v_next, p_period_end),
    'plan', v_sub.plan_code, null, jsonb_build_object('subscription_id', p_sub, 'store_txn_id', p_txn_ref, 'month', 1));
  update public.subscriptions set period_start = p_period_start, period_end = p_period_end,
    next_grant_at = v_next, grant_ref = p_txn_ref
  where id = p_sub;
  return v_credits;
end $$;

-- Month n of a quarterly or yearly plan: roll over the month before, grant this month's credits and
-- count them on the purchase (so a refund claws back only what was granted). Paused plans wait.
create function public.job_monthly_plan_grants() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  s public.subscriptions;
  v_plan jsonb;
  v_month int;
  v_key text;
  v_next timestamptz;
  v_txn uuid;
  v_count int := 0;
begin
  for s in select * from public.subscriptions
           where next_grant_at is not null and next_grant_at <= now()
             and status in ('active', 'cancelled', 'grace', 'billing_retry')
           order by next_grant_at limit 500
  loop
    perform pg_advisory_xact_lock(hashtext(s.user_id::text));
    if s.next_grant_at >= s.period_end then
      update public.subscriptions set next_grant_at = null where id = s.id;
      continue;
    end if;
    v_plan := public._plan(s.plan_code);
    -- Months already granted for this purchase, plus one (counting, not date maths: 31 Jan + 1 month
    -- is 28 Feb, which age() would call 0 months).
    v_month := (select count(*) from public.credit_ledger
                where user_id = s.user_id and reason = 'plan_grant' and meta ->> 'store_txn_id' = s.grant_ref)::int + 1;
    v_key := 'plan:' || s.grant_ref || ':m' || v_month;
    v_next := s.period_start + make_interval(months => v_month);
    if v_next >= s.period_end then
      v_next := null;
    end if;
    v_txn := gen_random_uuid();
    if not exists (select 1 from public.credit_ledger where idempotency_key = v_key) then
      perform public.roll_over(s.user_id, s.plan_code, v_txn, v_key, coalesce(v_next, s.period_end));
      perform public._ledger_add(s.user_id, (v_plan ->> 'total_credits')::int, 'plan_grant', 'plan', v_txn, v_key,
        coalesce(v_next, s.period_end), 'plan', s.plan_code, null,
        jsonb_build_object('subscription_id', s.id, 'store_txn_id', s.grant_ref, 'month', v_month));
      update public.transactions set credits_granted = credits_granted + (v_plan ->> 'total_credits')::int
      where id = (select t.id from public.transactions t
                  where t.subscription_id = s.id and t.kind = 'plan' and t.status = 'succeeded'
                    and s.grant_ref in (t.store || ':' || t.store_txn_id, t.store_txn_id)
                  order by t.created_at desc limit 1);
      v_count := v_count + 1;
    end if;
    update public.subscriptions set next_grant_at = v_next where id = s.id;
  end loop;
  return v_count;
end $$;
revoke all on function public.job_monthly_plan_grants() from public, anon, authenticated;
select cron.schedule('monthly_plan_grants', '7 * * * *', 'select public.job_monthly_plan_grants()');

-- ─── Spend: author earning rounded per ledger row ───────────────────────────
create or replace function public.spend_credits(p_user uuid, p_amount integer, p_reason public.ledger_reason,
                                                p_book uuid, p_chapter_uid uuid, p_author uuid, p_key text,
                                                p_meta jsonb default '{}', p_counterparty uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := 'u:' || p_user || ':' || p_key;
  v_first public.credit_ledger;
  v_txn uuid := gen_random_uuid();
  v_balance int;
  v_left int := p_amount;
  v_take int;
  v_first_id bigint;
  v_id bigint;
  b record;
begin
  if p_key is null or length(p_key) < 8 or length(p_key) > 100 then
    perform public._raise('bad_key');
  end if;
  if p_amount is null or p_amount <= 0 then
    perform public._raise('bad_amount');
  end if;
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  select * into v_first from public.credit_ledger where idempotency_key = v_key;
  if found then
    return jsonb_build_object('ledger_id', v_first.id, 'txn_id', v_first.txn_id,
      'spent', -(select sum(delta) from public.credit_ledger where txn_id = v_first.txn_id),
      'balance', public._balance(p_user), 'replayed', true);
  end if;

  if p_reason = 'gift_out' and coalesce((public._config('gifting_frozen'))::boolean, false) then
    perform public._raise('gifting_frozen');
  end if;

  v_balance := public._balance(p_user);
  if v_balance < p_amount then
    perform public._raise('insufficient_credits',
      jsonb_build_object('missing', p_amount - v_balance, 'balance', v_balance, 'need', p_amount));
  end if;

  for b in
    select bucket, sum(delta)::int as available from public.credit_ledger
    where user_id = p_user group by bucket having sum(delta) > 0
    order by array_position(array['rollover', 'plan', 'promo', 'topup']::public.ledger_bucket[], bucket)
  loop
    exit when v_left = 0;
    v_take := least(v_left, b.available);
    v_left := v_left - v_take;
    v_balance := v_balance - v_take;
    insert into public.credit_ledger (user_id, delta, reason, bucket, txn_id, ref_type, ref_id,
      idempotency_key, book_id, chapter_uid, author_id, author_earning_kobo, counterparty_user_id,
      balance_after, meta, rate_version)
    values (p_user, -v_take, p_reason, b.bucket, v_txn, case when p_book is not null then 'book' end,
      p_book::text, case when v_first_id is null then v_key else v_key || '#' || b.bucket end,
      p_book, p_chapter_uid, p_author,
      case when p_author is not null then public._author_earning(v_take) else 0 end,
      p_counterparty, v_balance, coalesce(p_meta, '{}'), public._rules_version())
    returning id into v_id;
    v_first_id := coalesce(v_first_id, v_id);
  end loop;

  if v_left > 0 then
    perform public._raise('insufficient_credits',
      jsonb_build_object('missing', v_left, 'balance', v_balance + p_amount - v_left, 'need', p_amount));
  end if;
  return jsonb_build_object('ledger_id', v_first_id, 'txn_id', v_txn, 'spent', p_amount,
    'balance', v_balance, 'replayed', false);
end $$;

-- ─── Author rate as numeric; reader amounts from app_config; plan period ─────
-- Same bodies as their latest versions, with only these lines changed.
CREATE OR REPLACE FUNCTION public.admin_earning_cycle(p_cycle uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  c public.earning_cycles;
  v_lines jsonb;
  v_excl jsonb;
begin
  perform public._require_payout_staff();
  select * into c from public.earning_cycles where id = p_cycle;
  if c.id is null then
    perform public._raise('not_found');
  end if;
  select coalesce(jsonb_agg(l order by l.payable_kobo desc, l.name), '[]') into v_lines from (
    select e.id, e.author_id, public._author_name(e.author_id) as name, e.book_credits, e.tip_message_credits,
      e.excluded_credits, e.amount_kobo, e.carry_in_kobo, e.adjustment_kobo, e.payable_kobo, e.status,
      e.held_reason, b.id as bank_account_id, b.status as bank_status,
      b.status = 'verified' and b.payouts_resume_at > now() as bank_paused
    from public.author_earnings e
    left join public.author_bank_accounts b on b.author_id = e.author_id and b.status in ('needs_review', 'verified')
    where e.cycle_id = c.id
  ) l;
  select coalesce(jsonb_object_agg(x.reason, jsonb_build_object('credits', x.credits, 'readers', x.readers)), '{}')
  into v_excl from (
    select x.reason, sum(x.credits) as credits, count(distinct l.user_id) as readers
    from public.earning_exclusions x join public.credit_ledger l on l.id = x.ledger_id
    where x.cycle_id = c.id group by x.reason
  ) x;
  return to_jsonb(c) || jsonb_build_object(
    'hold_ends_at', c.closed_at + make_interval(days => coalesce(c.hold_days, 0)),
    'prepared_name', case when c.prepared_by is not null then public._author_name(c.prepared_by) end,
    'approved_name', case when c.approved_by is not null then public._author_name(c.approved_by) end,
    'lines', v_lines, 'exclusions', v_excl,
    'previous_failed', (select count(*) from public._open_failures(null) f
                        join public.author_earnings e on e.id = f.author_earning_id
                        join public.earning_cycles pc on pc.id = e.cycle_id where pc.month < c.month),
    'previous_failed_month', (select max(pc.month) from public._open_failures(null) f
                              join public.author_earnings e on e.id = f.author_earning_id
                              join public.earning_cycles pc on pc.id = e.cycle_id where pc.month < c.month),
    'author_rate_kobo', (select coalesce(round(max(l.author_earning_kobo::numeric / nullif(-l.delta, 0)), 2), 1111.11)
                         from public.credit_ledger l
                         where l.author_id is not null and l.delta < 0
                           and l.created_at >= public._cycle_start(c.month)
                           and l.created_at < public._cycle_end(c.month)));
end $function$;

CREATE OR REPLACE FUNCTION public.admin_earning_settings()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  c public.earning_cycles;
begin
  perform public._require_payout_staff();
  select * into c from public.earning_cycles where status <> 'open' order by month desc limit 1;
  return jsonb_build_object(
    'current', to_jsonb(public._earning_settings()),
    'can_save', public.is_staff('super_admin'),
    'author_rate_kobo', coalesce((public._rules() ->> 'author_rate_kobo')::numeric, 1111.11),
    'last_month', c.month,
    'exclusions', (select coalesce(jsonb_object_agg(x.reason, jsonb_build_object('credits', x.credits,
                                                                                 'readers', x.readers)), '{}')
                   from (select x.reason, sum(x.credits) as credits, count(distinct l.user_id) as readers
                         from public.earning_exclusions x join public.credit_ledger l on l.id = x.ledger_id
                         where x.cycle_id = c.id group by x.reason) x),
    'log', (select coalesce(jsonb_agg(jsonb_build_object('hold_days', s.hold_days,
              'min_payout_kobo', s.min_payout_kobo, 'payout_day', s.payout_day,
              'gift_loop_detection', s.gift_loop_detection, 'effective_from', s.effective_from,
              'changed_name', case when s.changed_by is not null then public._author_name(s.changed_by) end,
              'note', s.note) order by s.effective_from desc), '[]')
            from (select * from public.earning_settings order by effective_from desc limit 20) s));
end $function$;

CREATE OR REPLACE FUNCTION public.statement_source(p_author uuid, p_cycle uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  c public.earning_cycles;
  e public.author_earnings;
  a public.author_profiles;
begin
  perform public._require_service('statement_source');
  select * into c from public.earning_cycles where id = p_cycle;
  select * into e from public.author_earnings where cycle_id = p_cycle and author_id = p_author;
  if c.id is null or e.id is null then
    return null;
  end if;
  select * into a from public.author_profiles where user_id = p_author;
  return jsonb_build_object(
    'kind', 'cycle', 'author_id', p_author, 'cycle_id', c.id,
    'month', to_char(c.month, 'YYYY-MM'), 'payout_date', c.payout_date,
    'pen_name', a.pen_name, 'legal_name', a.legal_name,
    'rate_kobo', coalesce((public._rules(public._cycle_end(c.month) - interval '1 second')
                           ->> 'author_rate_kobo')::numeric, 1111.11),
    'books', (select coalesce(jsonb_agg(jsonb_build_object('title', coalesce(r.title, 'Book'),
                'credits', r.credits, 'kobo', r.kobo) order by r.kobo desc, r.title), '[]')
              from public._statement_rows(p_author, public._cycle_start(c.month), public._cycle_end(c.month)) r
              where not r.is_tip),
    'tips_credits', (select coalesce(sum(r.credits), 0) from public._statement_rows(p_author,
                       public._cycle_start(c.month), public._cycle_end(c.month)) r where r.is_tip),
    'tips_kobo', (select coalesce(sum(r.kobo), 0) from public._statement_rows(p_author,
                    public._cycle_start(c.month), public._cycle_end(c.month)) r where r.is_tip),
    'excluded_credits', e.excluded_credits,
    'amount_kobo', e.amount_kobo, 'carry_in_kobo', e.carry_in_kobo, 'adjustment_kobo', e.adjustment_kobo,
    'payable_kobo', e.payable_kobo, 'status', e.status, 'held_reason', e.held_reason,
    'carried', e.carried_to is not null,
    'payout', (select jsonb_build_object('reference', p.reference, 'status', p.status, 'settled_at', p.settled_at)
               from public.payouts p where p.author_earning_id = e.id order by p.attempt desc limit 1));
end $function$;

CREATE OR REPLACE FUNCTION public.studio_earnings(p_month date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_history jsonb;
  st public.earning_settings := public._earning_settings();
begin
  if not exists (select 1 from public.author_profiles where user_id = v_uid) then
    raise exception 'not_author' using errcode = 'P0001';
  end if;
  select coalesce(jsonb_agg(public._author_month(v_uid, m::date)
                            || jsonb_build_object('payout', public._studio_payout(v_uid, m::date))
                            order by m desc), '[]')
  into v_history
  from generate_series(
    date_trunc('month', (select approved_at from public.author_profiles where user_id = v_uid)
                        at time zone 'Africa/Lagos'),
    date_trunc('month', now() at time zone 'Africa/Lagos'),
    interval '1 month') m;
  return jsonb_build_object('month', public._author_month(v_uid, p_month), 'history', v_history,
                            'min_payout_kobo', st.min_payout_kobo,
                            'kobo_per_credit', coalesce((public._rules() ->> 'author_rate_kobo')::numeric, 1111.11),
                            'hold_days', st.hold_days, 'payout_day', st.payout_day);
end $function$;

CREATE OR REPLACE FUNCTION public.get_credits_screen(p_limit integer DEFAULT 50, p_before timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  v_lines jsonb;
begin
  with rows as (
    select l.*, b.title as book_title from public.credit_ledger l
    left join public.books b on b.id = l.book_id
    where l.user_id = v_user
  ), chapters as (
    select 'book_chapters' as kind, r.book_id::text as key, max(r.created_at) as at, sum(r.delta)::int as delta,
           max(r.book_title) as title,
           jsonb_build_object('book_id', r.book_id,
             'paid', -sum(r.delta)::int,
             'price', (select e.effective_price from public.book_effective e where e.book_id = r.book_id),
             'items', jsonb_agg(jsonb_build_object('id', r.id, 'reason', r.reason, 'delta', r.delta,
                        'at', r.created_at, 'chapter_uid', r.chapter_uid,
                        'chapter', (select c.title from public.chapters c
                                    join public.books bb on bb.current_revision_id = c.revision_id
                                    where bb.id = r.book_id and c.chapter_uid = r.chapter_uid))
                      order by r.created_at desc)) as detail
    from rows r where r.reason in ('chapter', 'undo') and r.book_id is not null and r.chapter_uid is not null
    group by r.book_id
  ), actions as (
    select r.reason::text as kind, r.txn_id::text || ':' || r.reason as key, max(r.created_at) as at,
           sum(r.delta)::int as delta, max(r.book_title) as title,
           jsonb_strip_nulls(jsonb_build_object('book_id', max(r.book_id::text), 'note', max(r.note),
             'ref_id', max(r.ref_id), 'counterparty', (select p.full_name from public.profiles p
                                                       where p.id = (array_agg(r.counterparty_user_id))[1]))) as detail
    from rows r where not (r.reason in ('chapter', 'undo') and r.book_id is not null and r.chapter_uid is not null)
    group by r.txn_id, r.reason
  ), lines as (
    select * from chapters union all select * from actions
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'key', key, 'at', at, 'delta', delta,
           'title', title, 'detail', detail) order by at desc), '[]')
  into v_lines
  from (select * from lines where delta <> 0 and (p_before is null or at < p_before)
        order by at desc limit least(greatest(p_limit, 1), 200)) x;

  return jsonb_build_object(
    'balance', public.my_credit_balance(),
    'plan', public._plan_state(v_user),
    'history', v_lines,
    'topups', public.get_plans() -> 'topups',
    'tip_presets', coalesce(public._config('tip_presets'), '[5, 10, 20]'),
    'message_cost', coalesce(public._config('author_message_cost_credits'), '1'),
    'gift_min', coalesce(public._config('gift_min_credits'), '2'));
end $function$;

CREATE OR REPLACE FUNCTION public.job_renewal_reminders()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_n int;
begin
  with due as (
    update public.subscriptions s set reminder_sent_for = s.period_end
    where s.status = 'active' and s.auto_renew
      and s.period_end > now() + interval '2 days' and s.period_end <= now() + interval '3 days'
      and s.reminder_sent_for is distinct from s.period_end
      and not ((select pl.period from public.plans pl where pl.code = s.plan_code) = 'monthly' and s.period_start > now() - interval '3 days')
    returning s.id, s.user_id, s.plan_code, s.period_end, s.store
  )
  select count(*) into v_n from (
    select pgmq.send('user_notify', jsonb_build_object('kind', 'renewal_reminder', 'user_id', d.user_id,
      'subscription_id', d.id, 'plan', d.plan_code, 'period_end', d.period_end,
      'price_kobo', case d.store when 'web' then (public._plan(d.plan_code) ->> 'price_web_kobo')::bigint
                                 else (public._plan(d.plan_code) ->> 'price_play_kobo')::bigint end))
    from due d) x;
  return v_n;
end $function$;


-- ─── Convert balances held before pricing v2, by naira value ───────────────
-- Old credits were worth ₦3, new ones ₦20: each bucket becomes round(old × 3 ÷ 20) (300 → 45). One
-- staff_adjust row per bucket, keyed, so running it again changes nothing. Plan and rollover credits
-- keep their expiry (the trigger only moves the balance).
create function public.convert_balances_v2() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  b record;
  v_new int;
  v_count int := 0;
begin
  for b in select c.user_id, x.bucket, x.amount
           from public.credit_balances c
           cross join lateral (values ('plan'::public.ledger_bucket, c.plan), ('rollover', c.rollover),
                                      ('topup', c.topup), ('promo', c.promo)) x(bucket, amount)
           where x.amount > 0
  loop
    perform pg_advisory_xact_lock(hashtext(b.user_id::text));
    v_new := round(b.amount * 3 / 20.0)::int;
    if public._ledger_add(b.user_id, v_new - b.amount, 'staff_adjust', b.bucket, gen_random_uuid(),
         'convert_v2:' || b.user_id || ':' || b.bucket, null, 'pricing', 'v2',
         format('Credits converted to the new prices: %s old credits (₦3 each) are %s new credits (₦20 each)',
                b.amount, v_new),
         jsonb_build_object('old', b.amount, 'new', v_new)) is not null then
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end $$;
revoke all on function public.convert_balances_v2() from public, anon, authenticated;

-- ─── New rules, in effect now ───────────────────────────────────────────────
insert into public.pricing_rule_versions (effective_at, rules, note, version, plan_check)
select now(), r.rules, 'Pricing v2: Dr. Adaeze''s plans', coalesce((select max(version) from public.pricing_rule_versions), 0) + 1,
       public._plan_check(r.rules)
from (select public._rules() || '{"credits_per_page": 0.4, "credit_value_kobo": 2000, "preview_pct": 10,
        "author_rate_kobo": 1111.11, "store_fee_pct": 30}'::jsonb as rules) r;

select public.convert_balances_v2();
select public.apply_pricing_rules();
