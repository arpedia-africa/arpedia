import { describe, expect, it } from 'vitest';
import {
  BOOK_CREDITS,
  DEFAULT_PLAN,
  LAUNCH_PLANS,
  approxBooks,
  laterStep,
  nextStep,
  normalisePhone,
  oldEnough,
  parseDob,
  perMonthNaira,
  reminderDate,
  reminderDay,
  renewalDate,
  resumeScreen,
  validStaffEmail,
} from './onboarding';

describe('staff invite address', () => {
  it('takes any normal address, whatever its domain', () => {
    for (const e of ['ada@arpedia.africa', 'Ada.Obi+work@gmail.com', "o'neil@mail.example.co.uk"])
      expect(validStaffEmail(e)).toBe(true);
  });
  it('refuses a half-typed address and more than one address', () => {
    for (const e of ['ada', 'ada@gmail', 'ada@.com', 'a@b.com,c@d.com', 'Ada <a@b.com>', 'a b@c.com', ''])
      expect(validStaffEmail(e)).toBe(false);
  });
});

describe('phone normalisation', () => {
  it('accepts the common Nigerian ways of typing a number', () => {
    for (const t of ['803 000 0000', '08030000000', '+2348030000000', '234 803-000-0000', '(0803) 000 0000'])
      expect(normalisePhone(t)).toBe('+2348030000000');
  });
  it('rejects wrong lengths and letters', () => {
    expect(normalisePhone('803 000 000')).toBeNull();
    expect(normalisePhone('80300000001')).toBeNull();
    expect(normalisePhone('803abc0000')).toBeNull();
    expect(normalisePhone('+447700900123')).toBeNull();
  });
  it('uses the country calling code', () => {
    expect(normalisePhone('024 123 4567', '233')).toBe('+233241234567');
  });
  it('keeps the whole number within E.164 lengths, as the database does', () => {
    expect(normalisePhone('123456', '1')).toBeNull();
    expect(normalisePhone('1234567', '1')).toBe('+11234567');
  });
});

describe('age check', () => {
  it('needs 16 full years', () => {
    expect(oldEnough('2010-11-18', '2026-11-18')).toBe(true);
    expect(oldEnough('2010-11-19', '2026-11-18')).toBe(false);
    expect(oldEnough('1899-12-31', '2026-11-18')).toBe(false);
  });
  it('parses DD / MM / YYYY and refuses impossible dates', () => {
    expect(parseDob('02 / 04 / 1990')).toBe('1990-04-02');
    expect(parseDob('29/02/2023')).toBeNull();
    expect(parseDob('1990-04-02')).toBeNull();
  });
});

describe('onboarding step order', () => {
  it('moves forward and finishes at the paywall', () => {
    expect(nextStep('signup')).toBe('interests');
    expect(nextStep('profile')).toBe('plans');
    expect(nextStep('plans')).toBe('done');
    expect(nextStep('done')).toBe('done');
  });
  it('never goes backwards', () => {
    expect(laterStep('role', nextStep('interests'))).toBe('role');
    expect(laterStep('theme', nextStep('theme'))).toBe('role');
  });
  it('resumes at the first unfinished screen, or Home', () => {
    expect(resumeScreen('signup')).toBe('interests');
    expect(resumeScreen('profile')).toBe('profile');
    expect(resumeScreen('plans')).toBeNull();
  });
});

describe('paywall maths', () => {
  it('has 12 launch plans, 4 tiers × 3 periods, defaulting to Standard monthly', () => {
    expect(LAUNCH_PLANS).toHaveLength(12);
    expect(LAUNCH_PLANS.map((p) => p.id)).toContain(DEFAULT_PLAN);
    expect(DEFAULT_PLAN).toBe('standard_monthly');
    const standard = LAUNCH_PLANS.filter((p) => p.tier === 'standard');
    expect(standard.map((p) => [p.id, p.name, p.priceNaira, p.credits, p.months])).toEqual([
      ['standard_monthly', 'Standard', 3000, 150, 1],
      ['standard_quarterly', 'Standard', 8550, 150, 3],
      ['standard_yearly', 'Standard', 32400, 150, 12],
    ]);
    expect([...new Set(LAUNCH_PLANS.map((p) => p.name))]).toEqual([
      'Mini',
      'Starter',
      'Standard',
      'Avid Reader',
    ]);
  });
  it('per-month labels: Standard is ₦3,000, ₦2,850, ₦2,700', () => {
    expect(LAUNCH_PLANS.filter((p) => p.tier === 'standard').map(perMonthNaira)).toEqual([3000, 2850, 2700]);
  });
  it('book estimates from the 90-credit book, at least 1', () => {
    expect(LAUNCH_PLANS.filter((p) => p.period === 'monthly').map((p) => approxBooks(p.credits))).toEqual([
      1, 1, 2, 3,
    ]);
    expect(BOOK_CREDITS).toBe(90);
    expect(approxBooks(0)).toBe(1);
  });
  it('reminder is 3 days before renewal', () => {
    expect(renewalDate('2026-11-18', 3)).toBe('2027-02-18');
    expect(reminderDate('2027-02-18')).toBe('2027-02-15');
    expect(reminderDay('2026-11-18', 3)).toBe(89);
    expect(renewalDate('2027-01-31', 1)).toBe('2027-02-28');
    expect(reminderDate('2027-03-01')).toBe('2027-02-26');
  });
});
