import { describe, expect, it } from 'vitest';
import { compareWords, furthestFit, wordAt, wordSpans, type WordBox } from './words';

const box = (block: number, start: number, left: number, top: number, w = 40): WordBox => ({
  block,
  start,
  end: start + 4,
  left,
  top,
  right: left + w,
  bottom: top + 20,
});
// Two lines of three words, then a new paragraph.
const page = [
  box(0, 0, 0, 0),
  box(0, 5, 50, 0),
  box(0, 10, 100, 0),
  box(0, 15, 0, 30),
  box(0, 20, 50, 30),
  box(1, 0, 0, 80),
];

describe('wordSpans', () => {
  it('takes whole words with their punctuation', () => {
    const t = 'Ẹ káàárọ̀, “Ọlá”!  She said';
    expect(wordSpans(t).map((s) => t.slice(s.start, s.end))).toEqual([
      'Ẹ',
      'káàárọ̀,',
      '“Ọlá”!',
      'She',
      'said',
    ]);
  });
  it('splits words a dash joins, and keeps hyphenated words whole', () => {
    const t = 'the house—and well-known';
    expect(wordSpans(t).map((s) => t.slice(s.start, s.end))).toEqual(['the', 'house—', 'and', 'well-known']);
  });
});

describe('wordAt', () => {
  it('finds the word under the finger', () => {
    expect(wordAt(page, 60, 10)?.word).toBe(page[1]);
    expect(wordAt(page, 60, 10)?.distance).toBe(0);
  });
  it('takes the last word of a line when the finger is past its end', () => {
    expect(wordAt(page, 300, 40)?.word).toBe(page[4]);
  });
  it('takes the nearer line between two lines and between paragraphs', () => {
    expect(wordAt(page, 10, 23)?.word).toBe(page[0]);
    expect(wordAt(page, 10, 28)?.word).toBe(page[3]);
    expect(wordAt(page, 10, 75)?.word).toBe(page[5]);
  });
  it('says how far the finger is, so a hold on empty space starts nothing', () => {
    expect(wordAt(page, 10, 300)!.distance).toBe(200);
    expect(wordAt([], 10, 10)).toBeNull();
  });
});

describe('order and limit', () => {
  it('orders by paragraph, then place in it', () => {
    expect([...page].reverse().sort(compareWords)).toEqual(page);
  });
  it('stops at the last word that fits, in both directions', () => {
    expect(furthestFit(3, 10, (i) => i <= 7)).toBe(7);
    expect(furthestFit(10, 0, (i) => i >= 4)).toBe(4);
    expect(furthestFit(3, 10, () => true)).toBe(10);
    expect(furthestFit(3, 10, (i) => i === 3)).toBe(3);
  });
});
