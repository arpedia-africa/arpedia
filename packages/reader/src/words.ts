// Word geometry for hold-and-draw highlighting (flow 04 rule 28). Pure: no DOM, so it is unit tested.

/** One line box of a word: `block` and `start`/`end` (characters into the block) give reading order. */
export interface WordBox {
  block: number;
  start: number;
  end: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The words of a block's text. A dash joins two words into one token, so it splits them here. */
export function wordSpans(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const m of text.matchAll(/[^\s—–]+[—–]*|[—–]+/g))
    out.push({ start: m.index, end: m.index + m[0].length });
  return out;
}

const gap = (v: number, lo: number, hi: number) => (v < lo ? lo - v : v > hi ? v - hi : 0);

/**
 * The word a finger at (x, y) means: the closest line first, then the closest word on that line. So a
 * finger past the end of a line takes its last word, and one between two lines takes the nearer line.
 */
export function wordAt(words: WordBox[], x: number, y: number): { word: WordBox; distance: number } | null {
  let line: WordBox | null = null;
  let dy = Infinity;
  for (const w of words) {
    const d = gap(y, w.top, w.bottom);
    // Lines can overlap a little when the spacing is tight: the closer middle wins a tie.
    if (d < dy || (d === dy && line && middle(w, y) < middle(line, y))) {
      line = w;
      dy = d;
    }
  }
  if (!line) return null;
  let word = line;
  let dx = Infinity;
  for (const w of words) {
    if (Math.abs((w.top + w.bottom) / 2 - (line.top + line.bottom) / 2) > (line.bottom - line.top) / 2)
      continue;
    const d = gap(x, w.left, w.right);
    if (d < dx) {
      word = w;
      dx = d;
    }
  }
  return { word, distance: Math.hypot(dx, dy) };
}
const middle = (w: WordBox, y: number) => Math.abs((w.top + w.bottom) / 2 - y);

/** Reading order. */
export const compareWords = (
  a: Pick<WordBox, 'block' | 'start'>,
  b: Pick<WordBox, 'block' | 'start'>,
): number => a.block - b.block || a.start - b.start;

/**
 * The furthest index from `from` towards `to` that still `fits` (rule 29's 1,000 characters). `fits`
 * must hold for `from` itself and stop holding once, so a search by halves finds it.
 */
export function furthestFit(from: number, to: number, fits: (i: number) => boolean): number {
  if (fits(to)) return to;
  let good = from;
  let bad = to;
  while (Math.abs(bad - good) > 1) {
    const mid = Math.trunc((good + bad) / 2);
    if (fits(mid)) good = mid;
    else bad = mid;
  }
  return good;
}
