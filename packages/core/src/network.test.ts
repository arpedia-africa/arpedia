import { describe, expect, it } from 'vitest';
import { LATE_WINDOW_MS, SLOW_AGAIN_MS, addLate, netNotice, showSlow } from './network';

describe('slow internet', () => {
  it('needs two late requests close together', () => {
    const one = addLate([], 1_000);
    expect(showSlow(one, 1_000, null)).toBe(false);
    expect(showSlow(addLate(one, 2_000), 2_000, null)).toBe(true);
  });

  it('forgets late requests from a while ago', () => {
    const later = 1_000 + LATE_WINDOW_MS;
    expect(addLate([1_000], later)).toEqual([later]);
    expect(showSlow([1_000, 2_000], 2_000 + LATE_WINDOW_MS, null)).toBe(false);
  });

  it('does not come back straight after it was shown', () => {
    const at = 1_000_000;
    expect(showSlow([at, at], at, at - SLOW_AGAIN_MS + 1)).toBe(false);
    expect(showSlow([at, at], at, at - SLOW_AGAIN_MS)).toBe(true);
  });
});

describe('netNotice', () => {
  it('shows the worst one only', () => {
    expect(netNotice({ connected: false, noInternet: true, slow: true })).toBe('offline');
    expect(netNotice({ connected: true, noInternet: true, slow: true })).toBe('no_internet');
    expect(netNotice({ connected: true, noInternet: false, slow: true })).toBe('slow');
    expect(netNotice({ connected: true, noInternet: false, slow: false })).toBeNull();
  });
});
