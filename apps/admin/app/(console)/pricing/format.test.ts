import { describe, expect, it } from 'vitest';
import { describeChange, ruleValue, type Rules } from './format';

const launch: Rules = {
  words_per_page: 250,
  credits_per_page: 0.4,
  credit_value_kobo: 2000,
  preview_pct: 10,
  split_pages: 20,
  undo_minutes: 10,
  author_rate_kobo: 1111.11,
  rollover_cap_plans: 1,
  pause_max_months: 3,
  auto_unlock_default: true,
  store_fee_pct: 30,
};

describe('Pay as you read rule (16-24)', () => {
  it('reads a version saved before the switch as On', () => {
    expect(describeChange(launch, { ...launch, pay_as_you_read: true })).toEqual([]);
  });

  it('names the switch when it is turned off and back on', () => {
    expect(describeChange(launch, { ...launch, pay_as_you_read: false })).toEqual(['Pay as you read On to Off']);
    expect(describeChange({ ...launch, pay_as_you_read: false }, launch)).toEqual(['Pay as you read Off to On']);
  });

  it('shows the author rate with kobo', () => {
    expect(ruleValue('author_rate_kobo', 1111.11)).toBe('₦11.11');
    expect(ruleValue('credit_value_kobo', 2000)).toBe('₦20');
  });

  it('shows the flag as On or Off', () => {
    expect(ruleValue('pay_as_you_read', false)).toBe('Off');
    expect(ruleValue('pay_as_you_read', true)).toBe('On');
  });
});
