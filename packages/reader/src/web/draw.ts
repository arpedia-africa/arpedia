// Hold and draw to highlight (flow 04 rules 20, 28–31). Hold on a word, then draw across the lines in
// one movement: whole words fill as the finger goes, forwards or back. Lifting keeps the selection,
// with a handle at each end. The phone's own text selection is off (styles.ts): it ended with every
// lift, so the touch on the next line cleared the first one, and foliate turned the page under it.
import type { Overlayer } from 'foliate-js/overlayer.js';
import { furthestFit, wordAt, wordSpans, type WordBox } from '../words';

const HOLD_MS = 350;
/** Movement that makes a touch a swipe or scroll rather than a hold. */
const SLOP = 10;
/** A hold further than this from any word starts nothing. */
const REACH = 16;
/** A finger this close to a handle takes it (48 px across). */
const HANDLE_REACH = 24;
/** Below the last line and above the first: staying there moves on. */
const EDGE = 22;
const EDGE_MS = 700;
export const MAX_SELECTION = 1000;
/** What a handle needs above the first line and below the last one. */
export const HANDLE_ROOM = 14;

const KEY = 'draw';
const INK = '#F5931F';

interface Point {
  node: Text;
  offset: number;
}
interface Span {
  start: Point;
  end: Point;
}
interface Block {
  text: string;
  nodes: { node: Text; at: number }[];
}

export interface DrawHost {
  overlayer(): Overlayer | undefined;
  color(): string;
  /** Drawing began: the app hides its toolbar and gives a light tap of vibration. */
  onStart(): void;
  /** The finger lifted: `clipped` when the passage hit the limit. */
  onSelect(range: Range, clipped: boolean): void;
  onClear(): void;
  /** Move on inside this chapter; false when there is nowhere to go. */
  move(dir: 1 | -1): Promise<boolean>;
}

export interface Drawer {
  readonly active: boolean;
  readonly drawing: boolean;
  /** Drops the selection; `quiet` when the app already knows. */
  clear(quiet?: boolean): void;
}

const BLOCKS = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,td,th,dt,dd,pre,div,section,body';

export function holdAndDraw(doc: Document, host: DrawHost): Drawer {
  let blocks: Block[] = [];
  let words: WordBox[] = [];
  let anchor: Span | null = null;
  let range: Range | null = null;
  let clipped = false;
  let drawing = false;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let edge: ReturnType<typeof setTimeout> | undefined;
  /** The finger, in page (not section) coordinates: the section moves under it when a page turns. */
  let finger = { x: 0, y: 0 };
  /** From a handle's knob to the line it belongs to: the knob sits beside its line, not on it. */
  let grip = { x: 0, y: 0 };
  let down: { x: number; y: number } | null = null;
  let ignoreClicksUntil = 0;

  const frame = () => {
    const r = (doc.defaultView?.frameElement as HTMLElement | null)?.getBoundingClientRect();
    return { x: r?.left ?? 0, y: r?.top ?? 0 };
  };

  /** The words on screen now. Rebuilt when drawing starts and after a page turn. */
  function measure() {
    blocks = [];
    words = [];
    const o = frame();
    const seen = { left: -o.x, right: window.innerWidth - o.x, top: -o.y, bottom: window.innerHeight - o.y };
    const onScreen = (r: DOMRect) =>
      r.width > 0 &&
      r.height > 0 &&
      r.right > seen.left &&
      r.left < seen.right &&
      r.bottom > seen.top &&
      r.top < seen.bottom;
    const byElement = new Map<Element, Block | null>();
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const el = n.parentElement?.closest(BLOCKS);
      if (!el || el.closest('[data-arp-gate],[data-arp-next]')) continue;
      let b = byElement.get(el);
      if (b === undefined) {
        b = Array.from(el.getClientRects()).some(onScreen) ? { text: '', nodes: [] } : null;
        byElement.set(el, b);
        if (b) blocks.push(b);
      }
      if (!b) continue;
      b.nodes.push({ node: n, at: b.text.length });
      b.text += n.data;
    }
    const r = doc.createRange();
    blocks.forEach((b, block) => {
      for (const w of wordSpans(b.text)) {
        const s = pointIn(b, w.start, false);
        const e = pointIn(b, w.end, true);
        r.setStart(s.node, s.offset);
        r.setEnd(e.node, e.offset);
        for (const q of Array.from(r.getClientRects()))
          if (onScreen(q))
            words.push({ block, ...w, left: q.left, top: q.top, right: q.right, bottom: q.bottom });
      }
    });
  }

  function pointIn(b: Block, chars: number, end: boolean): Point {
    let i = b.nodes.length - 1;
    while (i > 0 && (end ? b.nodes[i]!.at >= chars : b.nodes[i]!.at > chars)) i--;
    return { node: b.nodes[i]!.node, offset: chars - b.nodes[i]!.at };
  }
  const spanOf = (w: WordBox): Span => {
    const b = blocks[w.block]!;
    return { start: pointIn(b, w.start, false), end: pointIn(b, w.end, true) };
  };

  function between(a: Span, b: Span): Range {
    const r = doc.createRange();
    r.setStart(a.start.node, a.start.offset);
    r.setEnd(a.end.node, a.end.offset);
    // Setting a boundary past the other one would collapse the range, so each side moves only outwards.
    if (r.comparePoint(b.start.node, b.start.offset) < 0) r.setStart(b.start.node, b.start.offset);
    if (r.comparePoint(b.end.node, b.end.offset) > 0) r.setEnd(b.end.node, b.end.offset);
    return r;
  }

  /** The range from the anchor to the word under the finger, stopped at the limit (rule 29). */
  function extend() {
    if (!anchor) return;
    const o = frame();
    const hit = wordAt(words, finger.x + grip.x - o.x, finger.y + grip.y - o.y);
    if (!hit) return;
    const from = anchor;
    const at = words.indexOf(hit.word);
    let next = between(from, spanOf(hit.word));
    clipped = next.toString().length > MAX_SELECTION;
    if (clipped) {
      const fits = (i: number) => between(from, spanOf(words[i]!)).toString().length <= MAX_SELECTION;
      const forward = next.startContainer === from.start.node && next.startOffset === from.start.offset;
      const home = words.findIndex((w) => {
        const s = spanOf(w).start;
        return s.node === from.start.node && s.offset === from.start.offset;
      });
      // The anchor may be on an earlier page: then the search starts at this page's nearest word.
      const base = home >= 0 ? home : forward ? 0 : words.length - 1;
      if (!fits(base)) return;
      next = between(from, spanOf(words[furthestFit(base, at, fits)]!));
    }
    if (
      range &&
      next.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
      next.compareBoundaryPoints(Range.END_TO_END, range) === 0
    )
      return;
    range = next;
    paint();
  }

  function paint() {
    if (range)
      host.overlayer()?.add(KEY, range, (rects: DOMRect[]) => art(rects, host.color(), !drawing), undefined);
  }

  function begin(from: Span, by = { x: 0, y: 0 }) {
    anchor = from;
    grip = by;
    drawing = true;
    clipped = false;
    host.onStart();
    // A touched handle changes nothing until it is moved.
    if (!range) extend();
    paint();
    watchEdge();
  }

  function finish() {
    drawing = false;
    clearTimeout(edge);
    edge = undefined;
    ignoreClicksUntil = Date.now() + 400;
    if (!range) return;
    paint();
    host.onSelect(range, clipped);
  }

  function clear(quiet = false) {
    clearTimeout(hold);
    clearTimeout(edge);
    edge = undefined;
    drawing = false;
    anchor = null;
    if (!range) return;
    range = null;
    host.overlayer()?.remove(KEY);
    if (!quiet) host.onClear();
  }

  /** Held above the first line or below the last one: go on, a page (or some lines) at a time. */
  function watchEdge() {
    const dir = finger.y > window.innerHeight - EDGE ? 1 : finger.y < EDGE ? -1 : 0;
    if (!drawing || !dir) {
      clearTimeout(edge);
      edge = undefined;
      return;
    }
    edge ??= setTimeout(() => {
      void host.move(dir).then((moved) => {
        edge = undefined;
        if (!drawing || !moved) return;
        measure();
        extend();
        watchEdge();
      });
    }, EDGE_MS);
  }

  /** The end of the selection a finger is on: the word at the other end becomes the anchor. */
  function handleAt(x: number, y: number): { from: Span; grip: { x: number; y: number } } | null {
    if (!range) return null;
    const ends = handlePoints(range);
    if (!ends) return null;
    const first = Math.hypot(x - ends.start.x, y - ends.start.y);
    const last = Math.hypot(x - ends.end.x, y - ends.end.y);
    if (Math.min(first, last) > HANDLE_REACH) return null;
    const at = first < last ? ends.start : ends.end;
    return { from: edgeWord(range, first < last), grip: { x: at.x - x, y: at.line - y } };
  }
  function edgeWord(r: Range, last: boolean): Span {
    // One character is enough to anchor: the range grows from it in whole words, and the far word is
    // already whole because the selection was.
    const s = { node: r.startContainer as Text, offset: r.startOffset };
    const e = { node: r.endContainer as Text, offset: r.endOffset };
    if (last) return { start: wordStartBefore(e), end: e };
    return { start: s, end: wordEndAfter(s) };
  }
  const blockOf = (n: Text) => {
    const b = blocks.find((x) => x.nodes.some((y) => y.node === n));
    const at = b?.nodes.find((y) => y.node === n)?.at;
    return b && at != null ? { b, at } : null;
  };
  function wordStartBefore(e: Point): Point {
    const f = blockOf(e.node);
    const w = f && wordSpans(f.b.text).find((x) => x.end === f.at + e.offset);
    return f && w ? pointIn(f.b, w.start, false) : { node: e.node, offset: Math.max(0, e.offset - 1) };
  }
  function wordEndAfter(s: Point): Point {
    const f = blockOf(s.node);
    const w = f && wordSpans(f.b.text).find((x) => x.start === f.at + s.offset);
    return f && w
      ? pointIn(f.b, w.end, true)
      : { node: s.node, offset: Math.min(s.node.length, s.offset + 1) };
  }

  // Capture, on the section document: these run before foliate's own touch code and the tap code,
  // and a drawing finger reaches neither.
  const own = (e: Event) => {
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
  };
  const place = (t: Touch) => {
    const o = frame();
    finger = { x: t.clientX + o.x, y: t.clientY + o.y };
  };

  doc.addEventListener(
    'touchstart',
    (e) => {
      clearTimeout(hold);
      if (drawing) return own(e);
      const t = e.touches[0];
      if (!t || e.touches.length > 1) {
        down = null;
        return;
      }
      place(t);
      down = { ...finger };
      if (range) {
        measure();
        const handle = handleAt(t.clientX, t.clientY);
        if (handle) {
          own(e);
          return begin(handle.from, handle.grip);
        }
      }
      hold = setTimeout(() => {
        if (!down) return;
        measure();
        const o = frame();
        const hit = wordAt(words, finger.x - o.x, finger.y - o.y);
        if (!hit || hit.distance > REACH) return;
        range = null;
        begin(spanOf(hit.word));
      }, HOLD_MS);
    },
    { capture: true, passive: false },
  );
  doc.addEventListener(
    'touchmove',
    (e) => {
      const t = e.touches[0];
      if (!t) return;
      if (drawing) {
        own(e);
        place(t);
        extend();
        watchEdge();
        return;
      }
      if (!down) return;
      place(t);
      if (Math.hypot(finger.x - down.x, finger.y - down.y) > SLOP) {
        clearTimeout(hold);
        down = null;
      } else e.stopImmediatePropagation(); // foliate would drag the page under a resting finger
    },
    { capture: true, passive: false },
  );
  const lift = (e: TouchEvent) => {
    clearTimeout(hold);
    down = null;
    if (!drawing) return;
    own(e);
    if (e.touches.length === 0) finish();
  };
  doc.addEventListener('touchend', lift, { capture: true });
  doc.addEventListener('touchcancel', lift, { capture: true });
  doc.addEventListener(
    'click',
    (e) => {
      if (Date.now() < ignoreClicksUntil) return own(e);
      // A tap elsewhere only puts the selection away (rule 30).
      if (!range) return;
      own(e);
      clear();
    },
    { capture: true },
  );
  // No copy menu, callout or dragging of links and pictures (rule 28).
  doc.addEventListener('contextmenu', (e) => e.preventDefault());
  doc.addEventListener('dragstart', (e) => e.preventDefault());

  return {
    get active() {
      return range != null;
    },
    get drawing() {
      return drawing;
    },
    clear,
  };
}

const lineOf = (range: Range, last: boolean) => {
  const r = Array.from(range.getClientRects()).filter((q) => q.width > 0 && q.height > 0);
  return last ? r[r.length - 1] : r[0];
};
/** Where the handles' knobs are, in section coordinates. */
function handlePoints(range: Range) {
  const first = range.cloneRange();
  const last = range.cloneRange();
  if (range.startContainer !== range.endContainer) {
    first.setEnd(range.startContainer, (range.startContainer as Text).length);
    last.setStart(range.endContainer, 0);
  }
  const a = lineOf(first, false);
  const b = lineOf(last, true);
  if (!a || !b) return null;
  return {
    start: { x: a.left, y: a.top - 6, line: (a.top + a.bottom) / 2 },
    end: { x: b.right, y: b.bottom + 6, line: (b.top + b.bottom) / 2 },
  };
}

const NS = 'http://www.w3.org/2000/svg';
const svg = (tag: string, attrs: Record<string, string | number>) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
};

/** The fill, looking as the saved highlight will, and the two handles once the finger has lifted. */
function art(rects: DOMRect[], color: string, handles: boolean) {
  const g = svg('g', {});
  const fill = svg('g', { fill: color });
  fill.style.opacity = 'var(--overlayer-highlight-opacity, .3)';
  fill.style.mixBlendMode = 'var(--overlayer-highlight-blend-mode, normal)';
  const seen = rects.filter((r) => r.width > 0 && r.height > 0);
  for (const r of seen) fill.append(svg('rect', { x: r.left, y: r.top, width: r.width, height: r.height }));
  g.append(fill);
  const first = seen[0];
  const last = seen[seen.length - 1];
  if (handles && first && last) {
    const at = (x: number, top: number, bottom: number, knob: number) => {
      g.append(svg('rect', { x: x - 1, y: top, width: 2, height: bottom - top, fill: INK }));
      g.append(svg('circle', { cx: x, cy: knob, r: 6, fill: INK }));
    };
    at(first.left, first.top, first.bottom, first.top - 6);
    at(last.right, last.top, last.bottom, last.bottom + 6);
  }
  return g;
}
