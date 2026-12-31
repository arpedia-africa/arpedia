import { describe, expect, it } from 'vitest';
import { KeyRing, type Sealed } from './keyring';

const sealed = (...ids: string[]): Sealed[] => ids.map((id) => ({ id, key: id }));
/** Unseals at once, except the ids in `slow`, which wait for `release`. */
function ring(slow: string[] = []) {
  let release = () => {};
  let fail = () => {};
  const gate = new Promise<void>((ok, no) => {
    release = ok;
    fail = () => no(new Error('unseal'));
  });
  const r = new KeyRing(async (k) => {
    if (slow.includes(k)) await gate;
    return new TextEncoder().encode(k);
  });
  return { r, release: () => release(), fail: () => fail() };
}
const text = (u?: Uint8Array) => (u ? new TextDecoder().decode(u) : undefined);

describe('KeyRing', () => {
  it('opens with the first keys while the rest are still on their way', async () => {
    const { r, release } = ring(['c2', 'c3']);
    const { rest } = await r.put(sealed('free', 'c1', 'c2', 'c3'), r.ask(), { first: ['free', 'c1'] });
    expect(text(r.get('c1'))).toBe('c1');
    expect(r.get('c2')).toBeUndefined();
    // Released, so no card asks for credits; but not a set to keep for offline.
    expect([r.has('c2'), r.has('c9'), r.whole]).toEqual([true, false, false]);
    const waiting = r.settled('c2').then(() => text(r.get('c2')));
    release();
    expect(await waiting).toBe('c2');
    await rest;
    expect(r.whole).toBe(true);
    expect(r.entries().map(([id]) => id)).toEqual(['free', 'c1', 'c2', 'c3']);
  });

  it('a key that fails to unseal is no longer promised', async () => {
    const { r, fail } = ring(['c2']);
    const { rest } = await r.put(sealed('free', 'c2'), r.ask(), { first: ['free'] });
    fail();
    await expect(rest).rejects.toThrow('unseal');
    await r.settled('c2');
    expect([r.has('free'), r.has('c2')]).toEqual([true, false]);
  });

  it('undo wins over a key still on its way', async () => {
    const { r, release } = ring(['c2']);
    const { rest } = await r.put(sealed('free', 'c2'), r.ask(), { first: ['free'] });
    expect(r.forget('c2')).toBe(true);
    release();
    await rest;
    expect(r.has('c2')).toBe(false);
  });

  it('an unlock made after the question is kept when the older answer lands', async () => {
    const { r } = ring();
    const asked = r.ask();
    await r.put(sealed('c5'), r.ask(), { merge: true });
    await r.put(sealed('free', 'c1'), asked);
    expect(
      r
        .entries()
        .map(([id]) => id)
        .sort(),
    ).toEqual(['c1', 'c5', 'free']);
  });

  it('a newer full answer drops chapters that are no longer allowed', async () => {
    const { r } = ring();
    r.load([
      ['c1', new Uint8Array(1)],
      ['c2', new Uint8Array(1)],
    ]);
    await r.put(sealed('free', 'c1'), r.ask());
    expect(r.has('c2')).toBe(false);
  });

  it('answers are taken in one at a time', async () => {
    const { r, release } = ring(['c2']);
    await r.put(sealed('free', 'c2'), r.ask(), { first: ['free'] });
    const second = r.put(sealed('c3'), r.ask(), { merge: true });
    release();
    await second;
    expect(r.entries().map(([id]) => id)).toEqual(['free', 'c2', 'c3']);
  });

  it('an unlock landing while the first keys are being unsealed waits for its turn', async () => {
    const { r, release } = ring(['c1', 'c2']);
    const opening = r.put(sealed('free', 'c1', 'c2'), r.ask(), { first: ['free', 'c1'] });
    const unlock = r.put(sealed('c3'), r.ask(), { merge: true });
    let early = false;
    void unlock.then(() => (early = r.has('c2') === false || !r.whole));
    release();
    await opening;
    expect(r.has('c2')).toBe(true);
    await unlock;
    expect([early, r.whole]).toEqual([false, true]);
    expect(r.entries().map(([id]) => id)).toEqual(['free', 'c1', 'c2', 'c3']);
  });
});
