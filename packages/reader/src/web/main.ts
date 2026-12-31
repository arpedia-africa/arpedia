// The reader bundle (flow 04 A, D–I): foliate-js over a loader that asks native for every file.
// No network, no keys, no tokens here. Native decrypts and decides which file (free or full) a
// chapter gets; this side draws, reports positions and selections, and holds forward moves at gates.
// First: fallbacks for older Android WebViews (foliate-js needs Object.groupBy / Map.groupBy).
import './polyfills';
import { EPUB } from 'foliate-js/epub.js';
import 'foliate-js/view.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import {
  indexParagraphs,
  pageAt,
  positionToPercent,
  wordsLeftInChapter,
  type ChapterAccess,
  type ReadingManifest,
} from '@arpedia/core/reading';
import {
  BRIDGE_VERSION,
  HIGHLIGHT_COLORS,
  parseFromNative,
  READER_THEMES,
  type DrawAnnotation,
  type Gate,
  type GateRoom,
  type NativeToWeb,
  type ReaderSettings,
  type RelocateDetail,
  type StartPosition,
  type WebToNative,
} from '../protocol';
import type { Rect } from '../placement';
import { makePictures } from './pictures';
import { makePull, type Dir } from './pull';
import { bookCss, UI_FONT } from './styles';
import { HANDLE_ROOM, holdAndDraw, type Drawer } from './draw';

declare const __BUNDLE_VERSION__: string;
declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(s: string): void };
  }
}

// foliate's custom element, loosely typed (the package ships no types).
interface FoliateView extends HTMLElement {
  book: Book;
  renderer: Renderer;
  lastLocation: { cfi: string; range: Range } | null;
  open(book: Book): Promise<void>;
  close(): void;
  init(o: { lastLocation?: string | null }): Promise<void>;
  goTo(t: unknown): Promise<unknown>;
  next(): Promise<void>;
  prev(): Promise<void>;
  addAnnotation(a: { value: string }, remove?: boolean): Promise<unknown>;
  deleteAnnotation(a: { value: string }): Promise<unknown>;
  getCFI(index: number, range: Range): string;
  resolveNavigation(t: unknown): { index: number; anchor?: (doc: Document) => Range | Element } | undefined;
  search(o: { query: string; index?: number }): AsyncGenerator<unknown>;
  clearSearch(): void;
}
interface Section {
  id: string;
  linear?: string;
  load: () => Promise<string>;
  unload?: () => void;
  createDocument?: () => Promise<Document>;
}
interface Book {
  sections: Section[];
  toc?: { label: string; href: string }[];
}
interface Renderer extends HTMLElement {
  page: number;
  pages: number;
  start: number;
  end: number;
  viewSize: number;
  size: number;
  atEnd: boolean;
  scrolled: boolean;
  containerPosition: number;
  getContents(): { index: number; doc: Document; overlayer?: Overlayer }[];
  render(): void;
  setStyles(css: string | [string, string]): void;
  next(distance?: number): Promise<void>;
  prev(distance?: number): Promise<void>;
  goTo(target: { index: number; anchor: () => number }): Promise<void>;
  nextSection(): Promise<void>;
  prevSection(): Promise<void>;
}

// ─── Messaging ───────────────────────────────────────────────────────────────
let seq = 0;
const nextId = () => `w${++seq}`;
function post(m: WebToNative & { id?: string }) {
  window.ReactNativeWebView?.postMessage(JSON.stringify({ v: BRIDGE_VERSION, ...m }));
}
const log = (message: string, level: 'info' | 'warn' = 'info') =>
  post({ type: 'log', payload: { level, message } });

const pendingFiles = new Map<
  string,
  { resolve: (b: Uint8Array | null) => void; reject: (e: Error) => void }
>();
const pendingAdvance = new Map<string, (d: { allow: boolean; reason?: string }) => void>();

function requestFile(path: string): Promise<Uint8Array | null> {
  const id = nextId();
  return new Promise((resolve, reject) => {
    pendingFiles.set(id, { resolve, reject });
    post({ type: 'resource.request', id, payload: { path } });
  });
}

const b64ToBytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const decoder = new TextDecoder();

// Optional package files foliate probes for; they don't exist in our books.
const OPTIONAL = /^META-INF\/(encryption|com\.apple|com\.kobobooks|calibre)/;

/** Strip anything executable before foliate renders it (flow 12 sanitises too; defence in depth). */
function scrub(text: string, path: string): string {
  if (!/\.x?html$/.test(path)) return text;
  return text
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, '');
}

const pictures = makePictures(requestFile);
/** The chapter file foliate is about to show. Search reads chapters too, and needs no pictures. */
let showing: string | null = null;
/** Chapters read for a pull (pull.ts), by file: foliate takes the same text when it opens one. */
const ahead = new Map<string, Promise<string | null>>();

async function readChapter(path: string): Promise<string | null> {
  const bytes = await requestFile(path);
  return bytes ? pictures.place(scrub(decoder.decode(bytes), path), path) : null;
}

const loader = {
  loadText: async (path: string) => {
    if (OPTIONAL.test(path)) return null;
    if (path === showing) return ahead.get(path) ?? readChapter(path);
    const bytes = await requestFile(path);
    return bytes ? scrub(decoder.decode(bytes), path) : null;
  },
  loadBlob: async (path: string) => {
    const bytes = await requestFile(path);
    if (!bytes) throw new Error(`missing ${path}`);
    return new Blob([bytes.slice().buffer]);
  },
  getSize: () => 0,
};

// ─── State ───────────────────────────────────────────────────────────────────
let view: FoliateView | null = null;
let book: Book | null = null;
let manifest: ReadingManifest | null = null;
let paraIndex: ReturnType<typeof indexParagraphs> = new Map();
let access: Record<string, ChapterAccess> = {};
let settings: ReaderSettings | null = null;
let gateRoom: GateRoom = { preview: 0, chapter: 0 };
const annotations = new Map<string, DrawAnnotation>(); // by cfi_range
/** Annotations from another revision, by id: re-anchored when their section opens (rule 44). */
const pending = new Map<string, DrawAnnotation>();
let markers: { para_id: string; count: number }[] = [];
let currentIndex = -1;
let advanceInFlight = false;
let lastRelocate: RelocateDetail | null = null;

const chapterAt = (index: number) => manifest?.chapters.find((c) => c.ord === index) ?? null;
const isGated = (index: number) => {
  const c = chapterAt(index);
  const a = c ? access[c.chapter_uid] : undefined;
  return a === 'partial' || a === 'locked';
};
const gateFor = (index: number): Gate | null => {
  const c = chapterAt(index);
  if (!c || !isGated(index)) return null;
  return { kind: access[c.chapter_uid] === 'partial' ? 'preview' : 'chapter', chapter_uid: c.chapter_uid };
};

/**
 * Hold the reader at the first gate at or after the open section: every later section becomes
 * non-linear, so foliate's own page turns and swipes stop at the gate's last page (rule 51).
 */
function applyGates() {
  if (!book) return;
  let gated = false;
  book.sections.forEach((s, i) => {
    s.linear = gated && i > currentIndex ? 'no' : 'yes';
    if (i >= currentIndex && isGated(i)) gated = true;
  });
}

// ─── The ends of a chapter ───────────────────────────────────────────────────
// foliate's own `atEnd` counts pages, so while scrolling it is already true two screens before the
// end; a gate must only ever be reached at the real end (rule 54).
const atChapterEnd = () => {
  const r = view?.renderer;
  if (!r) return false;
  return r.scrolled ? r.viewSize - r.end <= 2 : r.page >= r.pages - 2;
};
const atChapterStart = () => {
  const r = view?.renderer;
  if (!r) return false;
  // Not `start`: on iPhone the page can stand a little above its top, and `start` drops the sign.
  return r.scrolled ? r.containerPosition <= 0 : r.page <= 1;
};
/** The section foliate opens after or before `index` (gates close the ones after them). */
const besides = (index: number, dir: Dir): number | null => {
  for (let i = index + dir; book && i >= 0 && i < book.sections.length; i += dir)
    if (book.sections[i]!.linear !== 'no') return i;
  return null;
};

// ─── Geometry ────────────────────────────────────────────────────────────────
function frameOffset(doc: Document) {
  const fe = doc.defaultView?.frameElement as HTMLElement | null;
  const r = fe?.getBoundingClientRect();
  return { x: r?.left ?? 0, y: r?.top ?? 0 };
}
function toViewport(doc: Document, r: DOMRect): Rect {
  const o = frameOffset(doc);
  return { x: r.left + o.x, y: r.top + o.y, w: r.width, h: r.height };
}
/** One box per line: union the client rects that share a line. */
function lineRects(doc: Document, range: Range): Rect[] {
  const lines: Rect[] = [];
  for (const r of Array.from(range.getClientRects())) {
    if (r.width < 1 || r.height < 1) continue;
    const v = toViewport(doc, r);
    const same = lines.find((l) => Math.abs(l.y - v.y) < v.h / 2);
    if (same) {
      const x2 = Math.max(same.x + same.w, v.x + v.w);
      const y2 = Math.max(same.y + same.h, v.y + v.h);
      same.x = Math.min(same.x, v.x);
      same.y = Math.min(same.y, v.y);
      same.w = x2 - same.x;
      same.h = y2 - same.y;
    } else lines.push(v);
  }
  const W = window.innerWidth;
  return lines.filter((l) => l.x + l.w > 0 && l.x < W);
}

// ─── Positions ───────────────────────────────────────────────────────────────
function paraOf(node: Node | null): Element | null {
  let el: Node | null = node;
  while (el && el.nodeType !== 1) el = el.parentNode;
  for (let e = el as Element | null; e; e = e.parentElement) if (e.id && paraIndex.has(e.id)) return e;
  return null;
}
/** Characters from the start of `para` to (node, offset); 0 when the point is outside it. */
function charsInto(para: Element | null, node: Node, offset: number): number {
  if (!para) return 0;
  const r = para.ownerDocument.createRange();
  r.setStart(para, 0);
  try {
    r.setEnd(node, offset);
  } catch {
    return 0;
  }
  return r.toString().length;
}
const countWords = (s: string) => (s.match(/\S+/g) ?? []).length;
function wordsInto(para: Element, node: Node, offset: number): number {
  const r = para.ownerDocument.createRange();
  r.setStart(para, 0);
  try {
    r.setEnd(node, offset);
  } catch {
    return 0;
  }
  return countWords(r.toString());
}

function gateTop(doc: Document): number | null {
  const g = doc.querySelector('[data-arp-gate]');
  if (!g) return null;
  const r = g.getBoundingClientRect();
  const v = toViewport(doc, r);
  return v.x >= 0 && v.x < window.innerWidth && v.y < window.innerHeight ? v.y : null;
}

const PEEK_HIDDEN = 'data-arp-peek-hidden';
/**
 * A locked chapter's gate is its first page (rules 51, 53, 54): the peek file can run to several
 * pages with a large font, so the blocks after the first page (and, with Auto-unlock off, after the
 * room for the card) are hidden, so the gate's one page is the first page. Headings are never
 * hidden. The section reloads with its full file on unlock, which shows them again (rule 8).
 */
function fitPeek(doc: Document): void {
  if (!view) return;
  const r = view.renderer;
  const g = doc.querySelector<HTMLElement>('[data-arp-gate]');
  if (!g) return;
  doc.querySelectorAll(`[${PEEK_HIDDEN}]`).forEach((el) => {
    (el as HTMLElement).style.removeProperty('display');
    el.removeAttribute(PEEK_HIDDEN);
  });
  const first = doc.body.firstElementChild;
  if (!first || first === g) return;
  const size = r.size;
  if (!(size > 0)) return;
  // While scrolling, the line that states the price sits under the gate and must show with it.
  const end = doc.querySelector('[data-arp-next]') ?? g;
  const fits = () => {
    const a = first.getBoundingClientRect();
    const b = end.getBoundingClientRect();
    return r.scrolled ? b.bottom - a.top <= size : b.left - a.left < size / 2;
  };
  const blocks = Array.from(doc.body.children).filter(
    (el) => el !== g && el !== end && el !== first && !/^H[1-6]$/.test(el.tagName),
  );
  while (!fits() && blocks.length > 0) {
    const el = blocks.pop() as HTMLElement;
    el.style.setProperty('display', 'none', 'important');
    el.setAttribute(PEEK_HIDDEN, '');
  }
}
/** The first paragraph the peek hid, if it starts on the page now shown (after an unlock). */
function hiddenStartsHere(doc: Document, id: string | null): boolean {
  if (!id || !view) return false;
  const el = doc.getElementById(id);
  if (!el) return false;
  const v = toViewport(doc, el.getBoundingClientRect());
  return v.x >= 0 && v.x < window.innerWidth && v.y >= 0 && v.y < window.innerHeight;
}

function onRelocate(loc: { cfi: string; range: Range }) {
  // While opening or reopening, foliate passes through the section start: not a real place.
  if (!manifest || !view || settling) return;
  const contents = view.renderer.getContents()[0];
  const index = contents?.index ?? currentIndex;
  const chapter = chapterAt(index);
  if (contents && gateFor(index)?.kind === 'chapter') {
    fitPeek(contents.doc);
    // Held: a move that still left the first page (late font load, a slider drag) goes back to it.
    const rr = view.renderer;
    if (rr.scrolled ? rr.start > rr.size : rr.page > 1) return void view.goTo(index);
  }
  // A page with no paragraph start on it (the tail of a long paragraph, the gate room) keeps the
  // place of the page before it in this chapter, so percent never steps back.
  const own = paraOf(loc.range.startContainer);
  const carried = !own && lastRelocate?.chapter_uid === chapter?.chapter_uid ? lastRelocate : null;
  const startPara =
    own ?? (carried?.para_id ? (contents?.doc.getElementById(carried.para_id) ?? null) : null);
  const endPara = paraOf(loc.range.endContainer);
  const offset = carried
    ? carried.offset
    : startPara
      ? wordsInto(startPara, loc.range.startContainer, loc.range.startOffset)
      : 0;
  const pos = {
    chapter_uid: chapter?.chapter_uid ?? '',
    para_id: startPara?.id ?? chapter?.paragraphs[0]?.id ?? '',
    offset_words: offset,
  };
  const r = view.renderer;
  const atFirst = r.scrolled ? r.start < 2 : r.page <= 1;
  const atEnd = atChapterEnd();
  const gate = atEnd ? gateFor(index) : null;
  const last = manifest.chapters[manifest.chapters.length - 1];
  const detail: RelocateDetail = {
    cfi: loc.cfi,
    para_id: startPara?.id ?? null,
    offset,
    chapter_uid: chapter?.chapter_uid ?? null,
    start_para: startPara?.id ?? null,
    end_para: endPara?.id ?? null,
    percent: positionToPercent(manifest, pos),
    page: pageAt(manifest, pos).page,
    words_left_in_chapter: wordsLeftInChapter(manifest, pos),
    at_first_page_of_chapter: atFirst,
    at_last_page_of_book: atEnd && !gate && !!last && chapter?.chapter_uid === last.chapter_uid,
    at_gate: gate,
    gate_top: gate && contents ? gateTop(contents.doc) : null,
  };
  lastRelocate = detail;
  post({ type: 'relocate', payload: detail });
  readyNeighbours();
}

// ─── Forward moves at a gate (rules 51–55) ───────────────────────────────────
function atGateNow(): Gate | null {
  if (!view) return null;
  return atChapterEnd() ? gateFor(currentIndex) : null;
}

/** Every scrolled pixel, in both layouts (foliate reports a new place only once things are still). */
function onScroll() {
  if (!view || settling) return;
  const r = view.renderer;
  if (drawer?.active && !drawer.drawing && Math.abs(r.start - drawnAt) > 8) drawer.clear();
  // The card at a gate appears at the end of the chapter and goes at once when the text moves.
  if (r.scrolled && view.lastLocation && !!atGateNow() !== !!lastRelocate?.at_gate)
    onRelocate(view.lastLocation);
  readyNeighbours();
}

/** While scrolling, the chapter beside the end the reader is near waits there (rule 22). */
function readyNeighbours() {
  const r = view?.renderer;
  if (!r?.scrolled || settling || pull.crossing) return;
  if (r.viewSize - r.end < r.size * 2) pull.prepare(1);
  if (r.start < r.size) pull.prepare(-1);
}

async function forward() {
  if (!view) return;
  const gate = atGateNow();
  if (!gate) return view.next();
  if (advanceInFlight) return;
  advanceInFlight = true;
  const doc = view.renderer.getContents()[0]?.doc;
  const firstHidden = doc?.querySelector(`[${PEEK_HIDDEN}]`);
  const hiddenId = firstHidden?.id || firstHidden?.querySelector('[id]')?.id || null;
  const id = nextId();
  const decision = await new Promise<{ allow: boolean; reason?: string }>((resolve) => {
    pendingAdvance.set(id, resolve);
    post({
      type: 'advance.request',
      id,
      payload: { from_chapter_uid: gate.chapter_uid, gate_kind: gate.kind },
    });
  });
  advanceInFlight = false;
  // On allow, native has already sent access.update (the section is reloaded with its full file).
  // A locked chapter's first page now shows the text the peek hid: stay, so none of it is skipped.
  if (decision.allow)
    await reopened.then(() => {
      const d = view?.renderer.getContents()[0]?.doc;
      if (d && gate.kind === 'chapter' && hiddenStartsHere(d, hiddenId)) return;
      return view?.next();
    });
}

// ─── Section setup ───────────────────────────────────────────────────────────
const fontFaces = () =>
  (document.head.querySelector('style')?.textContent ?? '').replace(/html,body\{[\s\S]*$/, '');

/** What a chapter wears on screen: fonts, its label, room for the app's card, the divider after it. */
function dress(doc: Document, index: number) {
  // Fonts declared on the page don't reach blob: section documents; give each its own copy.
  if (!doc.getElementById('arp-fonts')) {
    const st = doc.createElement('style');
    st.id = 'arp-fonts';
    st.textContent = fontFaces();
    doc.head?.append(st);
  }
  const c = chapterAt(index);
  const h = doc.querySelector('body > h1, h1');
  if (h && c && c.kind === 'chapter') {
    const n = manifest!.chapters.filter((x) => x.kind === 'chapter' && x.ord <= c.ord).length;
    h.setAttribute('data-arp-label', `Chapter ${n}`);
  }
  // Room for the native card at a gate: appended last, so no earlier CFI changes.
  const gate = gateFor(index);
  const room = gate ? (gate.kind === 'preview' ? gateRoom.preview : gateRoom.chapter) : 0;
  doc.querySelector('[data-arp-gate]')?.remove();
  // A locked chapter always gets the marker (0 px with Auto-unlock on), so its peek can be fitted to
  // the first page (rules 53, 54).
  if (room > 0 || gate?.kind === 'chapter') {
    const g = doc.createElement('div');
    g.setAttribute('data-arp-gate', gate!.kind);
    g.style.height = `${room}px`;
    g.style.breakInside = 'avoid';
    doc.body.append(g);
  }
  divide(doc, index, gate, room);
}

function decorate(doc: Document, index: number) {
  dress(doc, index);
  // The same section is decorated again when access or the card heights change: listen once.
  if (!drawers.has(doc)) {
    watchSelection(doc);
    watchTaps(doc);
    pull.watch(doc);
  }
  reanchor(doc, index);
}

// ─── Scroll: on to the next chapter (rule 22) ────────────────────────────────
const SCROLL_STEP = 160;

/**
 * The divider after a chapter while scrolling: what comes next and how to get there. Appended last,
 * like the gate room, and its words are attributes, so no CFI or selection ever includes it.
 */
function divide(doc: Document, index: number, gate: Gate | null, room: number) {
  doc.querySelector('[data-arp-next]')?.remove();
  if (settings?.layout !== 'scroll' || !manifest) return;
  // At a gate with a card, the card says it all.
  if (gate && room > 0) return;
  const after = gate ? index : besides(index, 1);
  const to = after === null ? null : chapterAt(after);
  if (!to) return;
  const n = manifest.chapters.filter((x) => x.kind === 'chapter' && x.ord <= to.ord).length;
  const d = doc.createElement('div');
  const name = to.kind === 'chapter' ? `Chapter ${n}` : null;
  d.setAttribute('data-arp-next', gate ? (name ?? 'This chapter') : name ? `Next: ${name}` : 'Next');
  if (gate)
    d.setAttribute('data-price', `${to.price_credits} ${to.price_credits === 1 ? 'credit' : 'credits'}`);
  const title = doc.createElement('i');
  title.setAttribute('data-title', to.title);
  d.append(title, doc.createElement('u')); // what to do next
  tellPull(d, 0);
  doc.body.append(d);
}

/** The divider's words for a pull this far along (0 to 1); a price is always in them (rule 54). */
function tellPull(d: HTMLElement, done: number) {
  const price = d.getAttribute('data-price');
  d.querySelector('u')?.setAttribute(
    'data-note',
    done >= 1
      ? `Let go to ${price ? `unlock for ${price}` : 'open'}`
      : price
        ? `${done > 0 ? 'Keep pulling' : 'Pull up again'} to unlock for ${price}`
        : 'Keep pulling',
  );
  d.style.setProperty('--pulled', `${Math.round(done * 100)}%`);
}

/** The page's own pull takes the place of the phone's bounce or glow at the ends. */
function stillEdges(r: Renderer) {
  const st = document.createElement('style');
  st.textContent = 'foliate-paginator::part(container){overscroll-behavior:none}';
  r.getRootNode().appendChild(st);
}

/** Chapters waiting out of sight are put away, with their text and any pictures only they use. */
function forgetNeighbours() {
  pull.clear();
  const open = book?.sections[currentIndex]?.id;
  for (const path of ahead.keys()) if (path !== open) pictures.release(path);
  ahead.clear();
}

const pull = makePull({
  page: () => view,
  doc: () => view?.renderer.getContents()[0]?.doc ?? null,
  color: () => READER_THEMES[settings?.theme ?? 'light'].page,
  html: (index) => {
    const path = book!.sections[index]!.id;
    let text = ahead.get(path);
    if (!text) {
      text = readChapter(path);
      ahead.set(path, text);
      // One that failed or was missing is read again next time.
      const mine = text;
      const forget = () => void (ahead.get(path) === mine && ahead.delete(path));
      text.then((t) => t === null && forget(), forget);
    }
    return text;
  },
  dress: (doc, index, resized) => {
    dress(doc, index);
    pictures.fill(doc, resized);
  },
  fit: (doc, index) => {
    if (gateFor(index)?.kind === 'chapter') fitPeek(doc);
  },
  neighbour: (dir) => (dir > 0 && gateFor(currentIndex) ? null : besides(currentIndex, dir)),
  atEdge: (dir) => !!view?.renderer.scrolled && !settling && (dir > 0 ? atChapterEnd() : atChapterStart()),
  gate: (dir) => {
    const g = dir > 0 ? gateFor(currentIndex) : null;
    if (!g) return null;
    return (g.kind === 'preview' ? gateRoom.preview : gateRoom.chapter) > 0 ? 'card' : 'price';
  },
  progress: (done) => {
    const d = view?.renderer.getContents()[0]?.doc.querySelector<HTMLElement>('[data-arp-next]');
    if (d) tellPull(d, done);
  },
  onStart: () => drawer?.clear(),
  landed: () => {
    forgetNeighbours();
    readyNeighbours();
  },
  open: async (dir, index) => {
    const v = view;
    if (!v) return;
    await new Promise<void>((there) => {
      const seen = () => {
        if (currentIndex !== index) return;
        v.removeEventListener('relocate', seen);
        there();
      };
      v.addEventListener('relocate', seen);
      // Straight to the chapter: on iPhone a page a little above its top makes `prev` only scroll.
      void v.renderer.goTo({ index, anchor: () => (dir > 0 ? 0 : 1) }).finally(() => setTimeout(there, 1500));
    });
  },
  // At a gate the app decides (rule 55); past the last page there is nothing to open.
  ask: (dir) => void (dir > 0 && forward()),
});

// ─── Selection (rules 28–31): hold and draw (draw.ts) ────────────────────────
let drawer: Drawer | null = null;
/** Where the page stood when the selection was made: any move from there puts it away (rule 30). */
let drawnAt = 0;
const drawers = new WeakMap<Document, Drawer>();

function watchSelection(doc: Document) {
  drawer = holdAndDraw(doc, {
    overlayer: () => view?.renderer.getContents()[0]?.overlayer,
    color: () => HIGHLIGHT_COLORS[settings?.highlight_color ?? 'yellow'],
    onStart: () => post({ type: 'selection.start' }),
    onSelect: (range, clipped) => reportSelection(doc, range, clipped),
    onClear: () => post({ type: 'selection.cleared' }),
    move: async (dir) => {
      if (!view) return false;
      const r = view.renderer;
      if (dir > 0 ? atChapterEnd() : atChapterStart()) return false;
      await (dir > 0
        ? r.next(r.scrolled ? SCROLL_STEP : undefined)
        : r.prev(r.scrolled ? SCROLL_STEP : undefined));
      return true;
    },
  });
  drawers.set(doc, drawer);
}

function reportSelection(doc: Document, range: Range, clipped: boolean) {
  if (!view) return;
  drawnAt = view.renderer.start;
  const index = view.renderer.getContents()[0]?.index ?? currentIndex;
  const fe = doc.defaultView?.frameElement as HTMLElement | null;
  const page = fe?.parentElement?.getBoundingClientRect();
  const startPara = paraOf(range.startContainer);
  const endPara = paraOf(range.endContainer);
  // The toolbar stays clear of the two handles.
  const rects = lineRects(doc, range);
  const first = rects[0];
  const last = rects[rects.length - 1];
  if (first && last) {
    first.y -= HANDLE_ROOM;
    first.h += HANDLE_ROOM;
    last.h += HANDLE_ROOM;
  }
  post({
    type: 'selection',
    payload: {
      cfi_range: view.getCFI(index, range),
      text: range.toString().slice(0, 500),
      para_id_start: startPara?.id ?? null,
      para_id_end: endPara?.id ?? null,
      start_char: charsInto(startPara, range.startContainer, range.startOffset),
      end_char: charsInto(endPara, range.endContainer, range.endOffset),
      chapter_uid: chapterAt(index)?.chapter_uid ?? null,
      rects,
      page_rect: { x: 0, y: page?.top ?? 0, w: window.innerWidth, h: window.innerHeight },
      clipped,
    },
  });
}

// ─── Taps and swipes (rule 20) ───────────────────────────────────────────────
function watchTaps(doc: Document) {
  let sx = 0;
  let sy = 0;
  let st = 0;
  doc.addEventListener(
    'touchstart',
    (e) => {
      const t = e.changedTouches[0];
      if (!t) return;
      sx = t.screenX;
      sy = t.screenY;
      st = e.timeStamp;
    },
    { passive: true },
  );
  doc.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0];
    if (!t || !view) return;
    const dx = t.screenX - sx;
    const dy = t.screenY - sy;
    if (view.renderer.scrolled) return; // watchPull
    // A committed forward swipe at a gate asks native (a half swipe sends nothing, rule 54).
    const committed = Math.abs(dx) > Math.abs(dy) && dx < -60;
    if (committed && e.timeStamp - st < 800 && atGateNow()) void forward();
  });
  doc.addEventListener('click', (e) => {
    if (!view) return;
    if ((e.target as Element | null)?.closest?.('a[href]')) return;
    const o = frameOffset(doc);
    const x = e.clientX + o.x;
    const y = e.clientY + o.y;
    // Annotation and marker taps are reported from foliate's hit test (show-annotation).
    if (hitAnything(doc, e.clientX, e.clientY)) return;
    const W = window.innerWidth;
    const zone = view.renderer.scrolled ? 'center' : x < W * 0.3 ? 'left' : x > W * 0.7 ? 'right' : 'center';
    post({ type: 'tap', payload: { zone, x, y } });
  });
}

const hitRects = new WeakMap<Document, { key: string; rects: DOMRect[] }[]>();
function hitAnything(doc: Document, x: number, y: number) {
  return (hitRects.get(doc) ?? []).some(({ rects }) =>
    rects.some((r) => r.top <= y && r.left <= x && r.bottom > y && r.right > x),
  );
}
function remember(doc: Document, key: string, range: Range) {
  const list = (hitRects.get(doc) ?? []).filter((h) => h.key !== key);
  list.push({ key, rects: Array.from(range.getClientRects()) });
  hitRects.set(doc, list);
}

// ─── Re-anchoring (rule 44): paragraph and offsets, then the quote, else the paragraph start ──
function keep(a: DrawAnnotation) {
  if (a.anchor) pending.set(a.id, a);
  else annotations.set(a.cfi_range, a);
}
function unkeep(id: string) {
  pending.delete(id);
  const a = [...annotations.values()].find((x) => x.id === id);
  if (!a) return;
  annotations.delete(a.cfi_range);
  void view?.deleteAnnotation({ value: a.cfi_range });
}

const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
function textNodes(root: Node): Text[] {
  const out: Text[] = [];
  const doc = root.ownerDocument ?? (root as Document);
  const w = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n as Text);
  return out;
}
/** The point `chars` characters into `para` (as `charsInto` counts them); null past its end. */
function pointAt(para: Element, chars: number): { node: Node; offset: number } | null {
  let left = chars;
  for (const t of textNodes(para)) {
    if (left <= t.data.length) return { node: t, offset: left };
    left -= t.data.length;
  }
  return left === 0 ? { node: para, offset: para.childNodes.length } : null;
}
function byOffsets(doc: Document, start: Element, a: DrawAnnotation): Range | null {
  const an = a.anchor!;
  const end = an.end_para_id ? doc.getElementById(an.end_para_id) : start;
  if (!end) return null;
  const s = pointAt(start, an.start_char);
  const e = pointAt(end, an.end_char);
  if (!s || !e) return null;
  const r = doc.createRange();
  try {
    r.setStart(s.node, s.offset);
    r.setEnd(e.node, e.offset);
  } catch {
    return null;
  }
  if (a.kind === 'bookmark') return r;
  const text = squash(r.toString());
  // Same paragraph, same text: nothing moved (offsets of 0 and 0 from older highlights fail here).
  if (!text || (an.quote && !text.startsWith(squash(an.quote)) && !squash(an.quote).startsWith(text)))
    return null;
  return r;
}
/** The quote inside `scope` (rule 44), mapped back onto its text nodes. */
function byQuote(doc: Document, root: Node, quote: string | null, within?: Range): Range | null {
  if (!quote?.trim()) return null;
  const nodes = textNodes(root).filter((n) => !within || within.intersectsNode(n));
  let text = '';
  const starts: number[] = [];
  for (const n of nodes) {
    starts.push(text.length);
    text += n.data;
  }
  const at = text.indexOf(quote);
  if (at < 0) return null;
  const find = (pos: number, end: boolean) => {
    for (let k = nodes.length - 1; k >= 0; k--)
      if (end ? starts[k]! < pos : starts[k]! <= pos) return { node: nodes[k]!, offset: pos - starts[k]! };
    return null;
  };
  const s = find(at, false);
  const e = find(at + quote.length, true);
  if (!s || !e) return null;
  const r = doc.createRange();
  r.setStart(s.node, s.offset);
  r.setEnd(e.node, e.offset);
  return r;
}
/** Where an annotation that lost its text goes: the start of its paragraph (its first sentence). */
function paraStart(doc: Document, para: Element, a: DrawAnnotation): Range {
  if (a.kind !== 'bookmark') return firstSentence(doc, para);
  const r = doc.createRange();
  r.setStart(para, 0);
  return r;
}

/**
 * Re-anchors the annotations from another revision that live in this section (rule 44). Only full
 * text: a locked chapter's peek is skipped (its text is cut), so they wait until it is unlocked.
 */
function reanchor(doc: Document, index: number) {
  if (!pending.size || !view || isGated(index)) return;
  const chapter = chapterAt(index);
  for (const a of [...pending.values()]) {
    const an = a.anchor!;
    const start = an.start_para_id ? doc.getElementById(an.start_para_id) : null;
    let range: Range | null = null;
    let moved = false;
    if (start) {
      range = byOffsets(doc, start, a);
      if (!range) {
        // The text moved inside the paragraphs it was made on: find the quote there.
        const end = (an.end_para_id ? doc.getElementById(an.end_para_id) : null) ?? start;
        const scope = doc.createRange();
        scope.setStartBefore(start);
        scope.setEndAfter(end);
        range = byQuote(doc, scope.commonAncestorContainer, an.quote, scope);
      }
      if (!range) {
        range = paraStart(doc, start, a);
        moved = true;
      }
    } else if (
      chapter &&
      an.chapter_uid === chapter.chapter_uid &&
      !(an.start_para_id && paraIndex.has(an.start_para_id))
    ) {
      // The paragraph is gone from this revision: the quote in its chapter, else the chapter's start.
      range = byQuote(doc, doc.body, an.quote);
      if (!range) {
        const first = chapter.paragraphs[0] ? doc.getElementById(chapter.paragraphs[0].id) : null;
        if (!first) continue;
        range = paraStart(doc, first, a);
        moved = true;
      }
    }
    if (!range) continue;
    const cfi = view.getCFI(index, range);
    const sp = paraOf(range.startContainer);
    const ep = paraOf(range.endContainer) ?? sp;
    pending.delete(a.id);
    const next: DrawAnnotation = {
      id: a.id,
      kind: a.kind,
      color: a.color,
      cfi_range: cfi,
      para_id: sp?.id ?? null,
    };
    annotations.set(cfi, next);
    if (a.kind !== 'bookmark') void view.addAnnotation({ value: cfi });
    post({
      type: 'annotation.reanchored',
      payload: {
        id: a.id,
        cfi_range: cfi,
        chapter_uid: chapter?.chapter_uid ?? an.chapter_uid,
        start_para_id: sp?.id ?? null,
        start_char: charsInto(sp, range.startContainer, range.startOffset),
        end_para_id: ep?.id ?? null,
        end_char: charsInto(ep, range.endContainer, range.endOffset),
        moved,
      },
    });
  }
}

// ─── Highlights and markers (rules 36, 46) ───────────────────────────────────
function drawHighlights() {
  if (!view) return;
  for (const a of annotations.values())
    if (a.kind !== 'bookmark') void view.addAnnotation({ value: a.cfi_range });
}

function onDrawAnnotation(e: Event) {
  const { draw, annotation, doc, range } = (e as CustomEvent).detail as {
    draw: (f: unknown, o: unknown) => void;
    annotation: { value: string };
    doc: Document;
    range: Range;
  };
  const a = annotations.get(annotation.value);
  if (!a) return;
  draw(Overlayer.highlight, { color: HIGHLIGHT_COLORS[a.color] });
  if (a.kind === 'note') draw(Overlayer.underline, { color: '#F5931F', width: 1.5 });
  remember(doc, 'a:' + a.id, range);
}

function onShowAnnotation(e: Event) {
  const { value, range } = (e as CustomEvent).detail as { value: string; range: Range };
  const doc = range.startContainer.ownerDocument!;
  if (value.startsWith('m:')) {
    post({ type: 'marker.tap', payload: { para_id: value.slice(2) } });
    return;
  }
  const a = annotations.get(value);
  if (!a) return;
  const box = range.getBoundingClientRect();
  post({ type: 'annotation.tap', payload: { id: a.id, rect: toViewport(doc, box) } });
}

/** The first sentence of a paragraph: what the dotted underline sits under (prototype .comm). */
function firstSentence(doc: Document, para: Element): Range {
  const r = doc.createRange();
  r.selectNodeContents(para);
  const walker = doc.createTreeWalker(para, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const m = /[.!?…]["'”’)]?(\s|$)/.exec(n.textContent ?? '');
    if (m) {
      r.setEnd(n, m.index + m[0].trimEnd().length);
      break;
    }
  }
  return r;
}

function dotted(rects: DOMRect[], o: { count: number; color: string; ink: string; tint: string }) {
  const NS = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(NS, 'g');
  for (const r of rects) {
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', String(r.left));
    line.setAttribute('x2', String(r.right));
    line.setAttribute('y1', String(r.bottom + 3));
    line.setAttribute('y2', String(r.bottom + 3));
    line.setAttribute('stroke', o.color);
    line.setAttribute('stroke-width', '2');
    line.setAttribute('stroke-dasharray', '2 3');
    g.append(line);
  }
  const last = rects[rects.length - 1];
  if (last) {
    // Count pill after the sentence (prototype .pnum): 11 px bold, 4/8 padding, full radius.
    const label = String(o.count);
    const w = 16 + 6.5 * label.length + 14;
    const h = 19;
    const x = last.right + 4;
    const y = last.top + (last.height - h) / 2;
    const pill = document.createElementNS(NS, 'rect');
    pill.setAttribute('x', String(x));
    pill.setAttribute('y', String(y));
    pill.setAttribute('width', String(w));
    pill.setAttribute('height', String(h));
    pill.setAttribute('rx', String(h / 2));
    pill.setAttribute('fill', o.tint);
    g.append(pill);
    const icon = document.createElementNS(NS, 'path');
    // i-chat, scaled to 11 px.
    icon.setAttribute('d', 'M2 2.5h8.5v5.5H5.2L2.8 10V8H2z');
    icon.setAttribute('transform', `translate(${x + 7} ${y + 4})`);
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', o.ink);
    icon.setAttribute('stroke-width', '1.2');
    icon.setAttribute('stroke-linejoin', 'round');
    g.append(icon);
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', String(x + 21));
    t.setAttribute('y', String(y + 13.5));
    t.setAttribute('fill', o.ink);
    t.setAttribute('font-size', '11');
    t.setAttribute('font-weight', '700');
    t.setAttribute('font-family', UI_FONT);
    t.textContent = label;
    g.append(t);
  }
  return g;
}

function drawMarkers() {
  if (!view || !settings) return;
  const c = view.renderer.getContents()[0];
  if (!c?.overlayer) return;
  const dark = settings.theme === 'dark';
  for (const m of markers) {
    const para = c.doc.getElementById(m.para_id);
    if (!para) continue;
    const range = firstSentence(c.doc, para);
    c.overlayer.add('m:' + m.para_id, range, (rects: DOMRect[]) =>
      dotted(rects, {
        count: m.count,
        color: '#F5931F',
        ink: dark ? '#F5B36A' : '#9A4F00',
        tint: dark ? 'rgba(245,147,31,.18)' : '#FDEEDB',
      }),
    );
    remember(c.doc, 'm:' + m.para_id, range);
  }
}

// ─── Styles ──────────────────────────────────────────────────────────────────
function applySettings(s: ReaderSettings) {
  settings = s;
  forgetNeighbours();
  if (!view) return;
  const r = view.renderer;
  const W = window.innerWidth;
  // Prototype .page: 24 px sides, 20 px top. foliate insets text by gap × width in total (outer
  // padding gW/2 plus half its inner column gap, also gW/2), so gap = 24 / W.
  r.setAttribute('gap', `${((24 / W) * 100).toFixed(3)}%`);
  r.setAttribute('margin', '20px');
  r.setAttribute('max-inline-size', `${W}px`);
  r.setAttribute('max-column-count', '1');
  r.setAttribute('flow', s.layout === 'scroll' ? 'scrolled' : 'paginated');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) r.removeAttribute('animated');
  else r.setAttribute('animated', '');
  r.setStyles(bookCss(s, window.innerHeight));
  const dark = s.theme === 'dark';
  view.style.setProperty('--overlayer-highlight-opacity', dark ? '.32' : '1');
  view.style.setProperty('--overlayer-highlight-blend-mode', dark ? 'normal' : 'multiply');
  document.documentElement.style.background = dark ? '#14110D' : s.theme === 'sepia' ? '#F6EBD9' : '#FFFFFF';
}

// ─── Open / reopen ───────────────────────────────────────────────────────────
let reopened: Promise<void> = Promise.resolve();

function mount(): FoliateView {
  const v = document.createElement('foliate-view') as FoliateView;
  v.addEventListener('relocate', (e) => {
    const d = (e as CustomEvent).detail as { cfi: string; range: Range };
    onRelocate(d);
  });
  v.addEventListener('load', (e) => {
    const { doc, index } = (e as CustomEvent).detail as { doc: Document; index: number };
    drawer?.clear();
    currentIndex = index;
    // The one that glided in stays until this chapter is painted (pull.ts clears it).
    if (!pull.crossing) forgetNeighbours();
    applyGates();
    decorate(doc, index);
    // A late picture moves the text below it: the markers beside it follow.
    pictures.fill(doc, () => requestAnimationFrame(drawMarkers));
  });
  v.addEventListener('create-overlay', () => {
    drawHighlights();
    drawMarkers();
  });
  v.addEventListener('draw-annotation', onDrawAnnotation);
  v.addEventListener('show-annotation', onShowAnnotation);
  // Links inside the book stay inside; anything external is ignored (no network).
  v.addEventListener('external-link', (e) => e.preventDefault());
  document.getElementById('book')!.replaceChildren(v);
  return v;
}

/**
 * Goes to a place. Resolves true when it couldn't be found and the page fell back (to the start of
 * the paragraph's or the saved chapter, or the first page).
 */
async function startAt(start: StartPosition | string | null): Promise<boolean> {
  if (!view) return false;
  if (typeof start === 'string') start = { cfi: start };
  // Rule 11: a CFI that no longer resolves (revision changed) re-anchors by paragraph id, then by
  // the saved chapter's start.
  if (start?.cfi && view.resolveNavigation(start.cfi)) {
    await view.init({ lastLocation: start.cfi });
    return false;
  }
  if (start?.para_id) {
    const c = paraIndex.get(start.para_id)?.chapter;
    if (c) {
      await view.goTo(c.ord);
      const doc = view.renderer.getContents()[0]?.doc;
      const el = doc?.getElementById(start.para_id);
      if (el) {
        await view.goTo(view.getCFI(c.ord, rangeOf(doc!, el)));
        return false;
      }
      return true;
    }
  }
  const saved = start?.chapter_uid
    ? manifest?.chapters.find((c) => c.chapter_uid === start.chapter_uid)
    : null;
  if (saved) {
    await view.goTo(saved.ord);
    return true;
  }
  await view.init({ lastLocation: null });
  return !!(start?.cfi || start?.para_id);
}
const rangeOf = (doc: Document, el: Element) => {
  const r = doc.createRange();
  r.selectNodeContents(el);
  r.collapse(true);
  return r;
};

async function open(p: Extract<NativeToWeb, { type: 'open' }>['payload']) {
  manifest = p.manifest;
  paraIndex = indexParagraphs(p.manifest);
  access = p.access;
  gateRoom = p.gate_room;
  annotations.clear();
  pending.clear();
  for (const a of p.annotations) keep(a);
  try {
    const epub = new EPUB(loader);
    book = (await epub.init()) as Book;
    for (const s of book.sections) {
      const { id, load, unload } = s;
      s.load = () => {
        showing = id;
        const src = load(); // reads `showing` before its first wait
        showing = null;
        return src;
      };
      s.unload = () => {
        pictures.release(id);
        unload?.();
      };
    }
  } catch (e) {
    post({ type: 'error', payload: { code: 'parse_failed', detail: String(e) } });
    return;
  }
  view = mount();
  try {
    settling = true;
    await view.open(book);
    view.renderer.addEventListener('scroll', onScroll);
    stillEdges(view.renderer);
    skipEmptyPage(view.renderer);
    applySettings(p.settings);
    post({
      type: 'opened',
      payload: {
        toc: (book.toc ?? []).map((t) => ({ label: t.label, href: t.href })),
        sections: book.sections.length,
      },
    });
    let moved = false;
    await settled(async () => {
      moved = await startAt(p.start);
    });
    if (moved) post({ type: 'start.moved' });
  } catch (e) {
    settling = false;
    post({ type: 'error', payload: { code: 'render_failed', detail: String(e) } });
  }
}

/** Hold position reports until the book stands at its target, then report that place once. */
let settling = false;
/**
 * foliate lays out again whenever its size changes, even while a chapter is still loading and its page
 * is empty, and throws. Loading ends with a layout of its own, so that one is skipped.
 */
function skipEmptyPage(r: Renderer) {
  const render = r.render.bind(r);
  r.render = () => {
    if (r.getContents().every((c) => c.doc?.body)) render();
  };
}

async function settled(go: () => Promise<unknown>) {
  settling = true;
  try {
    await go();
  } finally {
    settling = false;
  }
  if (view?.lastLocation) onRelocate(view.lastLocation);
}

/** After an unlock or undo: reload the open section with its new file at the same place (rule 8). */
function reopen(): Promise<void> {
  const at = view?.lastLocation?.cfi ?? null;
  reopened = (async () => {
    if (!book || !settings) return;
    drawer?.clear();
    forgetNeighbours();
    settling = true;
    for (const s of book.sections) s.unload?.();
    view?.close();
    view = mount();
    await view.open(book);
    view.renderer.addEventListener('scroll', onScroll);
    stillEdges(view.renderer);
    skipEmptyPage(view.renderer);
    applySettings(settings);
    await settled(() => startAt(at));
  })().catch((e) => {
    settling = false;
    post({ type: 'error', payload: { code: 'render_failed', detail: String(e) } });
  });
  return reopened;
}

// ─── Search (rule 25): only what the reader can open ─────────────────────────
async function search(query: string) {
  if (!view || !book || !manifest) return;
  const items: { cfi: string; excerpt: string; chapter_uid: string | null }[] = [];
  let lockedLeft = false;
  for (const c of manifest.chapters) {
    const a = access[c.chapter_uid];
    if (a === 'locked' || a === 'partial') lockedLeft = true;
    if (a === 'locked') continue;
    for await (const r of view.search({ query, index: c.ord })) {
      const hit = r as { cfi?: string; excerpt?: { pre: string; match: string; post: string } } | 'done';
      if (hit === 'done' || !hit.cfi) continue;
      const ex = hit.excerpt;
      items.push({
        cfi: hit.cfi,
        excerpt: ex ? `${ex.pre}${ex.match}${ex.post}` : '',
        chapter_uid: c.chapter_uid,
      });
      if (items.length >= 200) break;
    }
  }
  view.clearSearch();
  post({ type: 'search.result', payload: { items, locked_left: lockedLeft, done: true } });
}

// ─── Native → web ────────────────────────────────────────────────────────────
async function onMessage(raw: unknown) {
  if (typeof raw !== 'string') return;
  const m = parseFromNative(raw);
  if (!m) return log('dropped message', 'warn');
  switch (m.type) {
    case 'open':
      return open(m.payload);
    case 'resource.response': {
      const p = pendingFiles.get(m.reply_to);
      if (!p) return;
      pendingFiles.delete(m.reply_to);
      if (m.payload.bytes_b64 != null) p.resolve(b64ToBytes(m.payload.bytes_b64));
      else if (m.payload.error === 'missing') p.resolve(null);
      else p.reject(new Error(m.payload.error ?? 'resource_failed'));
      return;
    }
    case 'goTo': {
      if (!view || !manifest) return;
      const t = m.payload;
      if ('cfi' in t) return void view.goTo(t.cfi);
      if ('chapter_uid' in t) {
        const c = manifest.chapters.find((x) => x.chapter_uid === t.chapter_uid);
        if (c) {
          currentIndex = c.ord;
          applyGates();
          await view.goTo(c.ord);
        }
        return;
      }
      if ('para_id' in t) return startAt({ para_id: t.para_id });
      if ('percent' in t) {
        const target = (t.percent / 100) * manifest.total_words;
        let pid: string | null = null;
        let words = 0;
        let ord = -1;
        for (const c of manifest.chapters)
          for (const p of c.paragraphs)
            if (p.words_before <= target) [pid, words, ord] = [p.id, p.words_before, c.ord];
        // Rule 21: a release past the first gate stops at it. A preview stops at its cut; a locked
        // chapter opens at its start, where its card shows.
        const gate = [...manifest.chapters].sort((a, b) => a.ord - b.ord).find((c) => isGated(c.ord));
        if (pid && gate && ord >= gate.ord) {
          const cut = manifest.preview_cut;
          const cutPara = cut?.chapter_uid === gate.chapter_uid ? paraIndex.get(cut.para_id) : undefined;
          if (access[gate.chapter_uid] === 'partial' && cut && cutPara) {
            if (ord > gate.ord || words > cutPara.words_before) pid = cut.para_id;
          } else {
            currentIndex = gate.ord;
            applyGates();
            return void view.goTo(gate.ord);
          }
        }
        if (pid) return startAt({ para_id: pid });
      }
      return;
    }
    case 'next':
      if (!view) return;
      return m.payload.unit === 'chapter' ? view.renderer.nextSection() : forward();
    case 'prev':
      if (!view) return;
      return m.payload.unit === 'chapter' ? view.renderer.prevSection() : view.prev();
    case 'settings.apply': {
      const at = view?.lastLocation?.cfi;
      drawer?.clear();
      applySettings(m.payload);
      const c = view?.renderer.getContents()[0];
      if (c) decorate(c.doc, c.index);
      if (at && view) await view.goTo(at);
      drawMarkers();
      return;
    }
    case 'access.update':
      access = m.payload.access;
      forgetNeighbours(); // read again with the new access
      if (m.payload.gate_room) gateRoom = m.payload.gate_room;
      applyGates();
      if (m.payload.reload_section) await reopen();
      else {
        const c = view?.renderer.getContents()[0];
        if (c) decorate(c.doc, c.index);
        if (view?.lastLocation) onRelocate(view.lastLocation);
      }
      return;
    // May arrive while the book is still opening (notes load behind it): kept, and drawn with the page.
    case 'annotations.set': {
      if (m.payload.replace) {
        for (const a of annotations.values()) void view?.deleteAnnotation({ value: a.cfi_range });
        annotations.clear();
        pending.clear();
      }
      for (const id of [...(m.payload.remove ?? []), ...m.payload.list.map((a) => a.id)]) unkeep(id);
      for (const a of m.payload.list) {
        keep(a);
        if (!a.anchor && a.kind !== 'bookmark') void view?.addAnnotation({ value: a.cfi_range });
      }
      // One from another revision may sit in the section on screen already.
      const c = view?.renderer?.getContents()[0];
      if (c && m.payload.list.some((a) => a.anchor)) reanchor(c.doc, c.index);
      return;
    }
    case 'markers.set':
      markers = m.payload.list;
      drawMarkers();
      return;
    case 'selection.clear':
      drawer?.clear(true);
      return;
    case 'advance.decision': {
      const r = pendingAdvance.get(m.reply_to);
      pendingAdvance.delete(m.reply_to);
      r?.(m.payload);
      return;
    }
    case 'search':
      return search(m.payload.query);
  }
}

// Android WebView delivers postMessage on document; iOS on window. Native is the only sender.
document.addEventListener('message', (e) => void onMessage((e as MessageEvent).data));
window.addEventListener('message', (e) => void onMessage(e.data));
window.addEventListener('error', (e) =>
  post({ type: 'error', payload: { code: 'render_failed', detail: String(e.message) } }),
);
// Read-only state for debugging (Chrome smoke, WebView inspector). Nothing secret lives here.
(window as unknown as { __arp?: unknown }).__arp = {
  get last() {
    return lastRelocate;
  },
  get page() {
    const r = view?.renderer;
    return r ? { page: r.page, pages: r.pages, atEnd: r.atEnd, index: currentIndex } : null;
  },
  /** A chapter is gliding in, or the page back to rest. */
  get crossing() {
    return pull.crossing;
  },
  get doc() {
    return view?.renderer.getContents()[0]?.doc;
  },
};
post({ type: 'ready', payload: { bundle_version: __BUNDLE_VERSION__ } });
