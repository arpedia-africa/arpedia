import { describe, expect, it } from 'vitest';
import { groupByMap, groupByObject, installPolyfills } from './polyfills';

describe('reader WebView fallbacks (older Android WebViews lack groupBy)', () => {
  it('groups like Object.groupBy, keeping order and passing the index', () => {
    const seen: number[] = [];
    const out = groupByObject(['a1', 'b1', 'a2'], (s, i) => {
      seen.push(i);
      return s.charAt(0);
    });
    expect(out).toEqual({ a: ['a1', 'a2'], b: ['b1'] });
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect(seen).toEqual([0, 1, 2]);
  });

  it('groups like Map.groupBy, with non-string keys', () => {
    const k = { id: 1 };
    const out = groupByMap([1, 2, 3, 4], (n) => (n % 2 ? k : null));
    expect(out.get(k)).toEqual([1, 3]);
    expect(out.get(null)).toEqual([2, 4]);
  });

  it('works on any iterable (foliate passes an HTMLCollection)', () => {
    const items = new Set(['x', 'y']);
    expect(groupByObject(items, () => 'all')).toEqual({ all: ['x', 'y'] });
  });

  it('installs only what is missing', () => {
    const oldObject: { groupBy?: unknown } = {};
    const oldMap: { groupBy?: unknown } = {};
    expect(installPolyfills(oldObject, oldMap)).toEqual(['Object.groupBy', 'Map.groupBy']);
    expect(oldObject.groupBy).toBe(groupByObject);
    expect(oldMap.groupBy).toBe(groupByMap);

    const native = () => 'native';
    const newObject = { groupBy: native };
    const newMap = { groupBy: native };
    expect(installPolyfills(newObject, newMap)).toEqual([]);
    expect(newObject.groupBy).toBe(native);
    expect(newMap.groupBy).toBe(native);
  });
});
