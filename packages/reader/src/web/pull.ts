// Scroll layout: the chapters before and after wait just out of sight, and a pull past either end of a
// chapter draws them in under the finger (flow 04 rule 22). foliate shows one chapter at a time, so the
// neighbour is a picture of itself: its opening (or closing) screen in a frame of its own, swapped for
// foliate's the moment it has the same chapter in place.

/** 1: the chapter after, -1: the chapter before. */
export type Dir = 1 | -1;

/** How far past the end a finger must pull, in px, and how much of that the page follows (firm). */
export const PULL = 96;
/** Longer where it spends credits (rule 54). */
export const PULL_PAID = 120;
export const GIVE = 0.36;
/** Where there is nothing to open the page barely moves. */
const GIVE_NOTHING = 0.2;
/** A finger that moved less than this is still a tap or a hold. */
const SLOP = 8;
const GLIDE_MS = 340;
const EASE = 'cubic-bezier(.22,1,.36,1)';
/** foliate's own space above and below a chapter while scrolling (its `margin`). */
const MARGIN = 20;

interface Panel {
  index: number;
  box: HTMLElement;
  frame: HTMLIFrameElement;
  ready: boolean;
  /** Taken away while it was still loading. */
  gone: () => void;
}

export interface PullHost {
  /** The element foliate draws in. */
  page(): HTMLElement | null;
  /** The chapter on screen. */
  doc(): Document | null;
  color(): string;
  /** A chapter's html, as foliate gets it. */
  html(index: number): Promise<string | null>;
  /** Everything the page adds to a chapter before it shows. `resized` runs when a late picture arrives. */
  dress(doc: Document, index: number, resized: () => void): void;
  /** Its fonts are in: whatever was measured against the screen is measured again. */
  fit(doc: Document, index: number): void;
  /** The chapter that a pull this way would open. */
  neighbour(dir: Dir): number | null;
  atEdge(dir: Dir): boolean;
  /** 'card': the app's own card covers the end. 'price': going on costs credits. */
  gate(dir: Dir): 'card' | 'price' | null;
  /** Shows how far the pull has come on the divider: 0 to 1. */
  progress(done: number): void;
  /** The page is about to move under the finger. */
  onStart(): void;
  /** Opens that chapter in foliate; resolves when it stands there. */
  open(dir: Dir, index: number): Promise<void>;
  /** The new chapter stands and its picture is gone. */
  landed(): void;
  /** Past a gate, or past the last chapter. */
  ask(dir: Dir): void;
}

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

export function makePull(host: PullHost) {
  const panels = new Map<Dir, Panel>();
  /** Chapters that could not be drawn: tried again with the next finger down, not on every scroll. */
  const failed = new Set<number>();
  /** A chapter is gliding in: nothing else moves until it stands. */
  let crossing = false;

  function drop(dir: Dir) {
    const p = panels.get(dir);
    panels.delete(dir);
    p?.box.remove();
    p?.gone();
  }
  function clear() {
    drop(1);
    drop(-1);
    failed.clear();
  }

  /** Loads the neighbour that side, once. */
  function prepare(dir: Dir) {
    const index = host.neighbour(dir);
    const old = panels.get(dir);
    if (old?.index === index) return;
    drop(dir);
    if (index === null || crossing || failed.has(index)) return;
    const box = document.createElement('div');
    box.style.cssText = `position:fixed;inset:0;overflow:hidden;visibility:hidden;pointer-events:none;background:${host.color()}`;
    const el = document.createElement('iframe');
    // Scripts stay off: nothing in here is ever touched.
    el.setAttribute('sandbox', 'allow-same-origin');
    el.setAttribute('scrolling', 'no');
    el.setAttribute('aria-hidden', 'true');
    el.tabIndex = -1;
    el.style.cssText = `position:absolute;left:0;width:100%;height:100%;border:0;${dir > 0 ? 'top' : 'bottom'}:${MARGIN}px`;
    box.append(el);
    document.body.append(box);
    const panel: Panel = { index, box, frame: el, ready: false, gone: () => {} };
    panels.set(dir, panel);
    void fill(dir, panel).catch(() => {
      if (panels.get(dir) !== panel) return;
      failed.add(panel.index);
      drop(dir);
    });
  }

  async function fill(dir: Dir, panel: Panel) {
    const html = await host.html(panel.index);
    if (html === null) throw new Error('missing');
    if (panels.get(dir) !== panel) return;
    // The book's own stylesheet: foliate has it open already, for the chapter on screen.
    const sheet = host.doc()?.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')?.href ?? '';
    const styled = html.replace(
      /(<link\b[^>]*?\shref=")[^"]*(")/,
      (_, a: string, b: string) => a + sheet + b,
    );
    const url = URL.createObjectURL(new Blob([styled], { type: 'application/xhtml+xml' }));
    await new Promise<void>((loaded) => {
      panel.frame.addEventListener('load', () => loaded(), { once: true });
      panel.gone = loaded; // a frame off the page never loads
      panel.frame.src = url;
    });
    URL.revokeObjectURL(url);
    if (panels.get(dir) !== panel) return;
    const doc = panel.frame.contentDocument;
    const now = host.doc();
    if (!doc?.body || doc.querySelector('parsererror')) throw new Error('unreadable');
    if (!now) return;
    // The same page: foliate's styles, and the sizes it put on the open chapter.
    for (const s of Array.from(now.head.querySelectorAll('style'))) doc.head.append(doc.importNode(s, true));
    doc.documentElement.style.cssText = now.documentElement.style.cssText;
    doc.body.style.cssText = now.body.style.cssText;
    doc.body.style.background = '';
    for (const img of Array.from(doc.querySelectorAll<HTMLElement>('img, svg'))) {
      img.style.cssText += `;max-width:100%!important;max-height:${window.innerHeight - MARGIN * 2}px!important;object-fit:contain!important;box-sizing:border-box!important`;
    }
    const size = () => {
      panel.frame.style.height = `${doc.documentElement.getBoundingClientRect().height}px`;
    };
    host.dress(doc, panel.index, size);
    size();
    await doc.fonts.ready;
    if (panels.get(dir) !== panel) return;
    host.fit(doc, panel.index);
    size();
    panel.ready = true;
  }

  /** The page and its neighbour, `y` px from rest. */
  function place(dir: Dir, y: string, ms = 0) {
    const page = host.page();
    if (!page) return;
    const move = ms && !calm() ? `transform ${ms}ms ${EASE}` : 'none';
    page.style.transition = move;
    page.style.transform = `translate3d(0,${y},0)`;
    const p = panels.get(dir);
    if (!p?.ready) return;
    p.box.style.transition = move;
    p.box.style.visibility = 'visible';
    p.box.style.transform = `translate3d(0,calc(${dir * 100}% + ${y}),0)`;
  }
  function rest(dir: Dir) {
    const page = host.page();
    if (page) page.style.transition = page.style.transform = '';
    const p = panels.get(dir);
    if (p) p.box.style.visibility = 'hidden';
  }

  async function settleBack(dir: Dir) {
    crossing = true;
    place(dir, '0px', GLIDE_MS);
    if (!calm()) await wait(GLIDE_MS);
    rest(dir);
    crossing = false;
  }

  async function cross(dir: Dir, index: number) {
    crossing = true;
    const p = panels.get(dir);
    const drawn = p?.ready && p.index === index;
    try {
      if (drawn) {
        place(dir, `${-dir * 100}%`, GLIDE_MS);
        if (!calm()) await wait(GLIDE_MS);
      }
      const page = host.page();
      if (page) page.style.transition = page.style.transform = '';
      await host.open(dir, index);
      const doc = host.doc();
      if (doc) await Promise.race([doc.fonts.ready, wait(400)]);
      // Two frames: foliate's chapter is painted before the picture of it goes.
      await frame();
      await frame();
    } finally {
      clear();
      crossing = false;
      host.landed();
    }
  }

  /** One finger on a chapter: scrolls as always, and past an end it pulls. */
  function watch(doc: Document) {
    let start: { x: number; y: number; fresh: boolean } | null = null;
    let dir: Dir | null = null;
    let from = 0;
    let pulled = 0;
    let told = false;

    const need = (d: Dir) => (host.gate(d) ? PULL_PAID : PULL);
    const letGo = () => {
      start = null;
      dir = null;
      pulled = 0;
      told = false;
      host.progress(0);
    };
    const cancel = () => {
      const d = dir;
      letGo();
      if (d !== null && !crossing) void settleBack(d);
    };

    doc.addEventListener(
      'touchstart',
      (e) => {
        if (dir !== null) return cancel();
        failed.clear();
        const t = e.touches[0];
        if (!t || crossing || e.touches.length > 1) return void (start = null);
        start = { x: t.screenX, y: t.screenY, fresh: host.atEdge(1) };
      },
      { passive: true },
    );
    doc.addEventListener(
      'touchmove',
      (e) => {
        const t = e.touches[0];
        if (!start || !t || crossing) return;
        const y = t.screenY;
        if (dir === null) {
          const dy = y - start.y;
          if (Math.abs(dy) < SLOP || Math.abs(t.screenX - start.x) > Math.abs(dy)) return;
          const way: Dir = dy < 0 ? 1 : -1;
          if (!host.atEdge(way)) {
            // Turned round or still scrolling: measured again from here.
            start.y = y;
            start.x = t.screenX;
            return;
          }
          // A pull that can spend credits starts with a finger put down at the price (rule 54).
          if (way > 0 && host.gate(way) && !start.fresh) return;
          dir = way;
          from = y;
          prepare(way);
          host.onStart();
        }
        if (e.cancelable) e.preventDefault();
        pulled = Math.max(0, (from - y) * dir);
        const gate = host.gate(dir);
        const some = gate === 'price' || host.neighbour(dir) !== null;
        if (gate !== 'card') place(dir, `${-dir * pulled * (some ? GIVE : GIVE_NOTHING)}px`);
        const done = Math.min(1, pulled / need(dir));
        if (dir > 0) host.progress(done);
        if (some && done === 1 && !told) navigator.vibrate?.(8);
        told = done === 1;
      },
      { passive: false },
    );
    doc.addEventListener('touchend', (e) => {
      if (e.touches.length) return;
      const d = dir;
      const go = d !== null && pulled >= need(d);
      letGo();
      if (d === null || crossing) return;
      const index = host.gate(d) ? null : host.neighbour(d);
      if (go && index !== null) return void cross(d, index);
      void settleBack(d);
      if (go) host.ask(d);
    });
    doc.addEventListener('touchcancel', cancel);
  }

  return {
    prepare,
    watch,
    clear,
    get crossing() {
      return crossing;
    },
  };
}
