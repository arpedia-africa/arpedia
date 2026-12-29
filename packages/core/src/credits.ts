// Credits and plans maths (docs/prd/09-credits-plans.md). Postgres is the source of truth for every
// credit movement; these helpers mirror its rules for the screens, the admin previews and the tests.

export type Bucket = 'rollover' | 'plan' | 'promo' | 'topup';

/** Rule 12: expiring credits first: rolled over, this period's plan, promo bonus, then top-up. */
export const SPEND_ORDER: readonly Bucket[] = ['rollover', 'plan', 'promo', 'topup'];

export type Balances = Record<Bucket, number>;

export type PlanTier = 'mini' | 'starter' | 'standard' | 'avid';
export type PlanPeriod = 'monthly' | 'quarterly' | 'yearly';
export type PlanCode = `${PlanTier}_${PlanPeriod}`;

export const PLAN_TIERS: readonly PlanTier[] = ['mini', 'starter', 'standard', 'avid'];
export const PLAN_PERIODS: readonly PlanPeriod[] = ['monthly', 'quarterly', 'yearly'];
export const PERIOD_MONTHS: Record<PlanPeriod, number> = { monthly: 1, quarterly: 3, yearly: 12 };
/** Discount on the monthly price for paying ahead: quarterly 5%, yearly 10%. */
export const PERIOD_DISCOUNT: Record<PlanPeriod, number> = { monthly: 0, quarterly: 0.05, yearly: 0.1 };

export interface PlanInfo {
  code: PlanCode;
  tier: PlanTier;
  period: PlanPeriod;
  months: number;
  /** Credits granted each month, also on quarterly and yearly plans. */
  credits: number;
  bonusCredits: number;
  pricePlayKobo: number;
  priceWebKobo: number;
}

/** Monthly price and credits of each plan (Dr. Adaeze's plans, Dec 2026). */
export const TIER_MONTHLY: Record<PlanTier, { name: string; credits: number; naira: number }> = {
  mini: { name: 'Mini', credits: 25, naira: 525 },
  starter: { name: 'Starter', credits: 50, naira: 1050 },
  standard: { name: 'Standard', credits: 150, naira: 3000 },
  avid: { name: 'Avid Reader', credits: 300, naira: 6000 },
};

/**
 * Price of a plan for a period in naira: monthly × months less the period discount. Quarterly prices
 * are rounded to the nearest ₦50 (₦1,496.25 → ₦1,500); the others come out whole.
 */
export function periodNaira(tier: PlanTier, period: PlanPeriod): number {
  const raw = TIER_MONTHLY[tier].naira * PERIOD_MONTHS[period] * (1 - PERIOD_DISCOUNT[period]);
  return period === 'quarterly' ? Math.round(raw / 50) * 50 : Math.round(raw);
}

export const PLANS: readonly PlanInfo[] = PLAN_TIERS.flatMap((tier) =>
  PLAN_PERIODS.map((period) => {
    const kobo = periodNaira(tier, period) * 100;
    return {
      code: `${tier}_${period}` as PlanCode,
      tier,
      period,
      months: PERIOD_MONTHS[period],
      credits: TIER_MONTHLY[tier].credits,
      bonusCredits: 0,
      pricePlayKobo: kobo,
      priceWebKobo: kobo,
    };
  }),
);

/** What each plan reads in a month (Dr. Adaeze's guide): a short line for cards, a long one for lists. */
export const TIER_READS: Record<PlanTier, { short: string; long: string }> = {
  mini: { short: '1 short story up to 70 pages', long: '1 short story up to 70 pages, or 2 up to 35' },
  starter: {
    short: '1 novella or 2 short stories',
    long: '1 novella up to 139 pages, or 2 short stories up to 69',
  },
  standard: {
    short: '2 novels, 3 novellas or 6 short stories',
    long: '2 novels up to 208 pages, 3 novellas or 6 short stories',
  },
  avid: {
    short: '4 novels, 6 novellas or 12 short stories',
    long: '4 novels up to 208 pages, 6 novellas or 12 short stories',
  },
};

/** What a month of the plan is enough for, on one line (checkout). */
export const TIER_ENOUGH: Record<PlanTier, string> = {
  mini: '1 or 2 short stories',
  starter: '1 novella or 2 short stories',
  standard: '2 novels or 6 short stories',
  avid: '4 novels or 12 short stories',
};

/** Who each plan suits (Dr. Adaeze's guide). */
export const TIER_FOR: Record<PlanTier, string> = {
  mini: 'Perfect for flash fiction and bite-sized stories',
  starter: 'Perfect for novellas, romance and inspirational fiction',
  standard: 'For at least two books every month',
  avid: 'For passionate readers who read all month',
};

/**
 * What paying ahead saves against the same plan bought monthly. Null when it saves nothing. The
 * percent is rounded, so Mini quarterly (₦1,500 against ₦1,575) reads 5%.
 */
export function planSaving(
  plan: { months: number; price_play_kobo: number },
  monthly: { price_play_kobo: number } | null | undefined,
): { kobo: number; pct: number } | null {
  if (!monthly || plan.months <= 1) return null;
  const full = monthly.price_play_kobo * plan.months;
  const kobo = full - plan.price_play_kobo;
  const pct = Math.round((kobo / full) * 100);
  return kobo > 0 && pct > 0 ? { kobo, pct } : null;
}

/** Tier and period from a plan code; the retired codes (monthly, quarterly, yearly) have no tier. */
export function splitPlanCode(code: string): { tier: PlanTier | null; period: PlanPeriod } {
  const [a, b] = code.split('_') as [string, string | undefined];
  const tier = (PLAN_TIERS as readonly string[]).includes(a) ? (a as PlanTier) : null;
  const p = (b ?? a) as PlanPeriod;
  return { tier, period: (PLAN_PERIODS as readonly string[]).includes(p) ? p : 'monthly' };
}

/** Credits granted each month. */
export const planCredits = (p: Pick<PlanInfo, 'credits' | 'bonusCredits'>) => p.credits + p.bonusCredits;
/** Credits over the whole paid period (12 monthly grants on a yearly plan). */
export const periodCredits = (p: Pick<PlanInfo, 'credits' | 'bonusCredits' | 'months'>) =>
  p.credits * p.months + p.bonusCredits;

/** Credits for a typical 250-page book (225 paid pages at 0.4 credits). */
export const TYPICAL_BOOK_CREDITS = 90;

/** Rule 4: about how many books a number of credits buys (90-credit example book), rounded down. */
export const aboutBooks = (credits: number, avgBookPrice = TYPICAL_BOOK_CREDITS) =>
  Math.max(0, Math.floor(credits / avgBookPrice));

/** Credit packs (top-ups). */
export const CREDIT_PACKS: readonly { code: string; credits: number; priceKobo: number }[] = [
  { code: 'credits_25', credits: 25, priceKobo: 50000 },
  { code: 'credits_50', credits: 50, priceKobo: 100000 },
  { code: 'credits_150', credits: 150, priceKobo: 300000 },
  { code: 'credits_300', credits: 300, priceKobo: 600000 },
];

/**
 * Rule 26: what Arpedia keeps per credit after the store fee. Must exceed the author rate.
 * net = price × (1 − fee) ÷ credits, in kobo.
 */
export function netPerCreditKobo(priceKobo: number, credits: number, storeFeePct = 30): number {
  if (credits <= 0) throw new RangeError('credits must be > 0');
  return (priceKobo * (1 - storeFeePct / 100)) / credits;
}

export interface PlanCheckRow {
  code: string;
  store: 'play' | 'web' | 'any';
  netPerCreditKobo: number;
  ok: boolean;
}

/** Plan check over every plan (Play and web price, credits over the whole period) and top-up. Save is disabled if any row fails. */
export function planCheck(
  plans: readonly PlanInfo[],
  topups: readonly { code: string; credits: number; priceKobo: number }[],
  rules: { authorRateKobo: number; storeFeePct: number },
): PlanCheckRow[] {
  const row = (code: string, store: PlanCheckRow['store'], price: number, credits: number): PlanCheckRow => {
    const net = netPerCreditKobo(price, credits, rules.storeFeePct);
    return { code, store, netPerCreditKobo: Math.round(net * 100) / 100, ok: net > rules.authorRateKobo };
  };
  return [
    ...plans.flatMap((p) => [
      row(p.code, 'play', p.pricePlayKobo, periodCredits(p)),
      row(p.code, 'web', p.priceWebKobo, periodCredits(p)),
    ]),
    ...topups.map((t) => row(t.code, 'any', t.priceKobo, t.credits)),
  ];
}

export interface RolloverResult {
  /** Rolled-over credits from the period before last, now expired. */
  expiredRollover: number;
  /** Unused plan credits moved to rollover (capped). */
  rolledOver: number;
  /** Unused plan credits over the cap, now expired. */
  expiredOverCap: number;
}

/**
 * Rule 11: at renewal into `nextPlan`, rolled-over credits still unspent expire; unused plan credits
 * carry over one period up to one plan's worth of the plan renewed into; the excess expires.
 */
export function rollOver(
  balances: Pick<Balances, 'plan' | 'rollover'>,
  nextPlan: PlanInfo,
  capPlans = 1,
): RolloverResult {
  const unused = Math.max(0, balances.plan);
  const cap = Math.floor(planCredits(nextPlan) * capPlans);
  const rolledOver = Math.min(unused, cap);
  return { expiredRollover: Math.max(0, balances.rollover), rolledOver, expiredOverCap: unused - rolledOver };
}

/** Rule 12: how a spend is taken from each bucket. Throws when the balance is short. */
export function spendFromBuckets(balances: Balances, amount: number): Partial<Record<Bucket, number>> {
  if (!Number.isInteger(amount) || amount <= 0) throw new RangeError('amount must be a whole number > 0');
  const out: Partial<Record<Bucket, number>> = {};
  let left = amount;
  for (const b of SPEND_ORDER) {
    const take = Math.min(left, Math.max(0, balances[b]));
    if (take > 0) out[b] = take;
    left -= take;
  }
  if (left > 0) throw new RangeError(`insufficient_credits: missing ${left}`);
  return out;
}

/** Add whole calendar months, keeping the day where it exists (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/** Next renewal for a plan that started (or last renewed) at `periodStart`. */
export const nextPeriodEnd = (periodStart: Date, plan: Pick<PlanInfo, 'months'>) =>
  addMonths(periodStart, plan.months);

/** Rule 17: a pause of 1–3 months starts when the paid period ends; billing resumes after it. */
export function pauseResumeDate(periodEnd: Date, months: number, maxMonths = 3): Date {
  if (!Number.isInteger(months) || months < 1 || months > maxMonths) {
    throw new RangeError(`months must be 1 to ${maxMonths}`);
  }
  return addMonths(periodEnd, months);
}

/** Rule 22: the renewal reminder goes out three days before, at 09:00 WAT (08:00 UTC). */
export function reminderAt(periodEnd: Date): Date {
  const d = new Date(periodEnd.getTime() - 3 * 86_400_000);
  // 09:00 in Lagos (UTC+1, no daylight saving).
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Rule 14: readable dates in Lagos time: "12 Nov 2026, 09:14". */
export function ledgerDate(iso: string | Date): string {
  const d = new Date(new Date(iso).getTime() + 3_600_000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm}`;
}

/** Ledger row time in Lagos time, as the admin tables show it: "Today, 08:12", "12 Nov, 21:14", "4 Dec 2025, 09:30". */
export function ledgerStamp(iso: string | Date, now: Date = new Date()): string {
  const d = new Date(new Date(iso).getTime() + 3_600_000);
  const n = new Date(now.getTime() + 3_600_000);
  const time = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  if (d.getUTCFullYear() !== n.getUTCFullYear()) return ledgerDate(iso);
  if (d.getUTCMonth() === n.getUTCMonth() && d.getUTCDate() === n.getUTCDate()) return `Today, ${time}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${time}`;
}

/** Short date in Lagos time: "12 Nov 2026". */
export function ledgerDay(iso: string | Date): string {
  const d = new Date(new Date(iso).getTime() + 3_600_000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** ₦ with thousands separators from kobo: 240000 → "₦2,400". */
export function naira(kobo: number): string {
  const n = kobo / 100;
  const whole = Number.isInteger(n) ? n.toString() : n.toFixed(2);
  return '₦' + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Rule 32: full refund if asked within 7 days and under 25% of the period's credits were used. */
export function refundRecommendation(daysSincePurchase: number, creditsGranted: number, creditsUsed: number) {
  return daysSincePurchase <= 7 && creditsUsed * 4 < Math.max(creditsGranted, 1) ? 'full' : 'partial';
}

/** Refund after spend: only unspent credits from the purchase come back; never below zero. */
export function clawback(granted: number, unspentInBuckets: number) {
  const removed = Math.min(Math.max(granted, 0), Math.max(unspentInBuckets, 0));
  return { removed, notRecoverable: Math.max(granted, 0) - removed };
}

/** Promo codes: 4 to 16 letters or digits, case-insensitive. */
export const normalizePromo = (code: string) => code.trim().toLowerCase();
export const isPromoCode = (code: string) => /^[a-z0-9]{4,16}$/.test(normalizePromo(code));
