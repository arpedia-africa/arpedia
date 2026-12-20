import { describe, expect, it } from 'vitest';
import { lastVerifyStepAt, verifyStepsDone } from './verifySteps';

describe('verifyStepsDone', () => {
  it('is null before the Worker reports a step', () => {
    expect(verifyStepsDone(undefined)).toBeNull();
    expect(
      verifyStepsDone({ received: '2026-11-29T10:00:00Z', converted: '2026-11-29T10:00:01Z' }),
    ).toBeNull();
  });
  it('counts steps done in order', () => {
    expect(verifyStepsDone({ file_read: 'a' })).toBe(1);
    expect(verifyStepsDone({ file_read: 'a', text_cleaned: 'b', chapters_found: 'c' })).toBe(3);
    expect(
      verifyStepsDone({
        file_read: 'a',
        text_cleaned: 'b',
        chapters_found: 'c',
        preview_built: 'd',
        screened: 'e',
      }),
    ).toBe(5);
  });
  it('never skips a missing earlier step', () => {
    expect(verifyStepsDone({ chapters_found: 'c' })).toBe(0);
    expect(verifyStepsDone({ file_read: 'a', preview_built: 'd' })).toBe(1);
  });
});

describe('lastVerifyStepAt', () => {
  it('takes the newest stamp of the five steps only', () => {
    expect(lastVerifyStepAt({ received: '2026-11-29T10:05:00Z' })).toBeNull();
    expect(
      lastVerifyStepAt({
        file_read: '2026-11-29T10:00:00Z',
        text_cleaned: '2026-11-29T10:00:20Z',
        received: 'x',
      }),
    ).toBe(Date.parse('2026-11-29T10:00:20Z'));
  });
});
