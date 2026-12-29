import { describe, expect, it } from 'vitest';
import {
  PLANS,
  aboutBooks,
  addMonths,
  clawback,
  isPromoCode,
  ledgerDate,
  ledgerStamp,
  ledgerDay,
  naira,
  netPerCreditKobo,
  nextPeriodEnd,
  pauseResumeDate,
  periodCredits,
  planCheck,
  planCredits,
  planSaving,
  refundRecommendation,
  reminderAt,
  rollOver,
  spendFromBuckets,
} from './credits';
import { bookPrice, standardPages } from './pricing';

const plan = (code: string) => PLANS.find((p) => p.code === code)!;
const TOPUPS = [
  { code: 'credits_25', credits: 25, priceKobo: 50000 },
  { code: 'credits_50', credits: 50, priceKobo: 100000 },
  { code: 'credits_150', credits: 150, priceKobo: 300000 },
  { code: 'credits_300', credits: 300, priceKobo: 600000 },
];

describe('plans', () => {
  it('has 4 tiers × 3 periods', () => {
    expect(PLANS).toHaveLength(12);
    expect(plan('standard_quarterly').months).toBe(3);
  });

  it('credits per month, same on every period; periodCredits covers the whole period', () => {
    expect(PLANS.filter((p) => p.period === 'monthly').map(planCredits)).toEqual([25, 50, 150, 300]);
    expect(PLANS.every((p) => p.bonusCredits === 0)).toBe(true);
    expect(periodCredits(plan('standard_monthly'))).toBe(150);
    expect(periodCredits(plan('standard_quarterly'))).toBe(450);
    expect(periodCredits(plan('standard_yearly'))).toBe(1800);
  });

  it('prices: quarterly 5% off to the nearest ₦50, yearly 10% off', () => {
    const naira = (code: string) => plan(code).pricePlayKobo / 100;
    expect([naira('mini_monthly'), naira('mini_quarterly'), naira('mini_yearly')]).toEqual([525, 1500, 5670]);
    expect([naira('starter_monthly'), naira('starter_quarterly'), naira('starter_yearly')]).toEqual([
      1050, 3000, 11340,
    ]);
    expect([naira('standard_monthly'), naira('standard_quarterly'), naira('standard_yearly')]).toEqual([
      3000, 8550, 32400,
    ]);
    expect([naira('avid_monthly'), naira('avid_quarterly'), naira('avid_yearly')]).toEqual([
      6000, 17100, 64800,
    ]);
    expect(PLANS.every((p) => p.pricePlayKobo === p.priceWebKobo)).toBe(true);
  });

  it('about N books from the 90-credit example book, rounded down', () => {
    expect(aboutBooks(150)).toBe(1);
    expect(aboutBooks(300)).toBe(3);
    expect(aboutBooks(89)).toBe(0);
    expect(aboutBooks(-5)).toBe(0);
  });
});

describe('plan check (rule 26)', () => {
  it('net per credit after a 30% store fee', () => {
    // Standard yearly: ₦32,400 × 0.7 ÷ 1,800 credits = ₦12.60
    expect(netPerCreditKobo(3240000, 1800)).toBeCloseTo(1260, 5);
    // Standard monthly: ₦3,000 × 0.7 ÷ 150 = ₦14
    expect(netPerCreditKobo(300000, 150)).toBeCloseTo(1400, 5);
    expect(netPerCreditKobo(300000, 150, 15)).toBeCloseTo(1700, 5);
  });

  it('every default plan and top-up beats the ₦11.11 author rate', () => {
    const rows = planCheck(PLANS, TOPUPS, { authorRateKobo: 1111.11, storeFeePct: 30 });
    expect(rows).toHaveLength(12 * 2 + 4);
    expect(rows.every((r) => r.ok)).toBe(true);
  });

  it('fails a plan whose net drops to or below the author rate', () => {
    const rows = planCheck(PLANS, TOPUPS, { authorRateKobo: 1300, storeFeePct: 30 });
    const yearlyPlay = rows.find((r) => r.code === 'standard_yearly' && r.store === 'play')!;
    expect(yearlyPlay.ok).toBe(false);
    expect(rows.find((r) => r.code === 'standard_monthly' && r.store === 'play')!.ok).toBe(true);
  });

  it('rejects zero credits', () => {
    expect(() => netPerCreditKobo(100, 0)).toThrow(RangeError);
  });
});

describe('rollover (rule 11)', () => {
  it('carries unused plan credits up to one month of the plan renewed into', () => {
    expect(rollOver({ plan: 100, rollover: 0 }, plan('standard_quarterly'))).toEqual({
      expiredRollover: 0,
      rolledOver: 100,
      expiredOverCap: 0,
    });
  });

  it('expires the excess over the cap and old rollover', () => {
    expect(rollOver({ plan: 400, rollover: 90 }, plan('standard_quarterly'))).toEqual({
      expiredRollover: 90,
      rolledOver: 150,
      expiredOverCap: 250,
    });
  });

  it('uses the new plan for the cap on a downgrade', () => {
    expect(rollOver({ plan: 2000, rollover: 0 }, plan('mini_monthly')).rolledOver).toBe(25);
  });
});

describe('spend order (rule 12)', () => {
  const bal = { rollover: 20, plan: 100, promo: 10, topup: 200 };

  it('rollover, then plan, then promo, then top-up', () => {
    expect(spendFromBuckets(bal, 15)).toEqual({ rollover: 15 });
    expect(spendFromBuckets(bal, 125)).toEqual({ rollover: 20, plan: 100, promo: 5 });
    expect(spendFromBuckets(bal, 330)).toEqual({ rollover: 20, plan: 100, promo: 10, topup: 200 });
  });

  it('insufficient balance throws with the shortfall', () => {
    expect(() => spendFromBuckets(bal, 331)).toThrow('insufficient_credits: missing 1');
  });

  it('rejects zero and fractions', () => {
    expect(() => spendFromBuckets(bal, 0)).toThrow(RangeError);
    expect(() => spendFromBuckets(bal, 1.5)).toThrow(RangeError);
  });
});

describe('dates', () => {
  it('renewal keeps the day, clamped to month end', () => {
    expect(nextPeriodEnd(new Date('2026-01-31T10:00:00Z'), plan('standard_monthly')).toISOString()).toBe(
      '2026-02-28T10:00:00.000Z',
    );
    expect(nextPeriodEnd(new Date('2026-11-19T10:00:00Z'), plan('standard_quarterly')).toISOString()).toBe(
      '2027-02-19T10:00:00.000Z',
    );
    expect(addMonths(new Date('2028-01-31T00:00:00Z'), 1).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });

  it('pause resume date is 1 to 3 months after the period ends', () => {
    expect(pauseResumeDate(new Date('2026-12-12T00:00:00Z'), 2).toISOString()).toBe(
      '2027-02-12T00:00:00.000Z',
    );
    expect(() => pauseResumeDate(new Date(), 4)).toThrow(RangeError);
    expect(() => pauseResumeDate(new Date(), 0)).toThrow(RangeError);
  });

  it('reminder three days before at 09:00 WAT', () => {
    expect(reminderAt(new Date('2026-12-12T15:00:00Z')).toISOString()).toBe('2026-12-09T08:00:00.000Z');
  });

  it('readable ledger dates in Lagos time', () => {
    expect(ledgerDate('2026-11-12T08:14:00Z')).toBe('12 Nov 2026, 09:14');
    expect(ledgerDate('2026-12-31T23:30:00Z')).toBe('1 Jan 2027, 00:30');
    expect(ledgerDay('2026-11-12T08:14:00Z')).toBe('12 Nov 2026');
    const now = new Date('2026-11-19T22:30:00Z'); // 23:30 in Lagos
    expect(ledgerStamp('2026-11-19T07:12:00Z', now)).toBe('Today, 08:12');
    expect(ledgerStamp('2026-11-12T20:14:00Z', now)).toBe('12 Nov, 21:14');
    expect(ledgerStamp('2025-12-04T08:30:00Z', now)).toBe('4 Dec 2025, 09:30');
  });
});

describe('book price rounding', () => {
  it('floor(pages × 0.9 × 0.4), minimum 1', () => {
    expect(bookPrice(standardPages(62_500))).toBe(90);
    expect(bookPrice(standardPages(62_400))).toBe(90);
    expect(bookPrice(251)).toBe(90);
    expect(bookPrice(1)).toBe(1);
  });
});

describe('money and refunds', () => {
  it('naira from kobo', () => {
    expect(naira(240000)).toBe('₦2,400');
    expect(naira(840000)).toBe('₦8,400');
    expect(naira(160)).toBe('₦1.60');
  });

  it('full refund within 7 days and under 25% used', () => {
    expect(refundRecommendation(3, 800, 100)).toBe('full');
    expect(refundRecommendation(3, 800, 200)).toBe('partial');
    expect(refundRecommendation(8, 800, 0)).toBe('partial');
  });

  it('clawback never goes below zero', () => {
    expect(clawback(800, 300)).toEqual({ removed: 300, notRecoverable: 500 });
    expect(clawback(800, 1200)).toEqual({ removed: 800, notRecoverable: 0 });
    expect(clawback(800, -5)).toEqual({ removed: 0, notRecoverable: 800 });
  });

  it('promo codes are 4 to 16 letters or digits, any case', () => {
    expect(isPromoCode(' Harmattan26 ')).toBe(true);
    expect(isPromoCode('abc')).toBe(false);
    expect(isPromoCode('has-dash')).toBe(false);
  });
});

describe('planSaving', () => {
  const at = (code: string) => ({
    months: PLANS.find((p) => p.code === code)!.months,
    price_play_kobo: PLANS.find((p) => p.code === code)!.pricePlayKobo,
  });
  it('compares paying ahead with the same plan bought monthly', () => {
    expect(planSaving(at('standard_yearly'), at('standard_monthly'))).toEqual({ kobo: 360000, pct: 10 });
    expect(planSaving(at('standard_quarterly'), at('standard_monthly'))).toEqual({ kobo: 45000, pct: 5 });
    expect(planSaving(at('mini_quarterly'), at('mini_monthly'))).toEqual({ kobo: 7500, pct: 5 });
  });
  it('claims nothing for a monthly plan, an unknown monthly price or a dearer plan', () => {
    expect(planSaving(at('mini_monthly'), at('mini_monthly'))).toBeNull();
    expect(planSaving(at('mini_yearly'), undefined)).toBeNull();
    expect(planSaving({ months: 3, price_play_kobo: 200000 }, at('mini_monthly'))).toBeNull();
  });
});
