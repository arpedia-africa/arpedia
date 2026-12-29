import { describe, expect, it } from 'vitest';
import { arrangeChapters, replayEdits, type OutlineChapter } from './arrange';

const ch = (key: string, n: number, front = false): OutlineChapter => ({
  key,
  title: key.toUpperCase(),
  front,
  words: n * 10,
  paras: Array.from({ length: n }, (_, i) => ({ text: `${key}${i}`, words: 10 })),
});
const book = [ch('title', 1, true), ch('a', 3), ch('b', 2)];

describe('arrangeChapters', () => {
  it('moves, joins, splits, renames and removes', () => {
    const out = replayEdits(book, [
      { op: 'move', ord: 2, to: 1 },
      { op: 'split', ord: 2, at: 1, title: 'Second half' },
      { op: 'merge_up', ord: 2 },
      { op: 'rename', ord: 1, title: 'B and more' },
      { op: 'remove', ord: 0 },
    ]);
    expect(out.map((c) => [c.title, c.words])).toEqual([
      ['B and more', 30],
      ['Second half', 20],
    ]);
    expect(out[0]!.paras.map((p) => p.text)).toEqual(['b0', 'b1', 'a0']);
    expect(book.map((c) => c.key)).toEqual(['title', 'a', 'b']);
  });

  it('refuses what the server refuses', () => {
    expect(arrangeChapters(book, { op: 'merge_up', ord: 0 })).toBeNull();
    expect(arrangeChapters(book, { op: 'move', ord: 1, to: 3 })).toBeNull();
    expect(arrangeChapters(book, { op: 'split', ord: 1, at: 3, title: 'x' })).toBeNull();
    expect(arrangeChapters(book, { op: 'split', ord: 1, at: 0, title: 'x' })).toBeNull();
    expect(arrangeChapters(book, { op: 'rename', ord: 9, title: 'x' })).toBeNull();
    // The last real chapter stays, front pages don't count.
    expect(arrangeChapters(book.slice(0, 2), { op: 'remove', ord: 1 })).toBeNull();
  });
});
