'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type ShelfBook = { src: string; title: string; author: string };

/*
 * The hero shelf. Books sit on a half ring seen from the front: each book's turn (rotateY) follows its
 * angle on the ring, so a book at 0° faces you on the left, at 90° it is edge-on at the top of the arc,
 * and at 180° it faces you again on the right. Three books rest on the right (the front one on top) and
 * the rest lean in a stack on the left. "Next" flips the front book over the top onto the stack, like
 * turning a page. On load the books start as one closed book, open a little, then riffle round once.
 * Positions are in px for a 189px wide book and scale with the real book width.
 */

const BASE_W = 189;
const RZ = 200; // depth of the ring
const STEP = 10.96; // degrees between neighbouring books
const FRONT = 147.27; // angle of the front book
// |x| of a book against its angle, 0°..90° (the ring is a little flatter than a circle)
const XS: [number, number][] = [
  [0, 136.3],
  [11, 127.7],
  [22, 115.2],
  [33, 101.1],
  [44, 84.7],
  [55, 66.4],
  [66, 46.5],
  [77, 25.7],
  [90, 0],
];

function halfX(a: number) {
  for (let i = 1; i < XS.length; i++) {
    const [a1, x1] = XS[i]!;
    const [a0, x0] = XS[i - 1]!;
    if (a <= a1) return x0 + ((x1 - x0) * (a - a0)) / (a1 - a0);
  }
  return 0;
}

const mod = (a: number, m: number) => ((a % m) + m) % m;

/** Angle on the ring for a book at slot position p (0 = front). Period n slots = 180°. */
function ringAngle(p: number, n: number) {
  const lap = Math.floor(p / n);
  const q = p - lap * n;
  const a = q <= n - 1 ? FRONT + STEP * q : FRONT + STEP * (n - 1) + (180 - STEP * (n - 1)) * (q - (n - 1));
  return a + lap * 180;
}

type Pose = { x: number; z: number; r: number };

function ringPose(p: number, n: number): Pose {
  const t = mod(ringAngle(p, n), 180);
  const z = RZ * Math.sin((t * Math.PI) / 180);
  return t <= 90 ? { x: -halfX(t), z, r: t } : { x: halfX(180 - t), z, r: t - 180 };
}

/** The closed book: every page squared up on the right, a hair of thickness showing. */
function pilePose(j: number, open: number): Pose {
  return {
    x: 150 - 14 * open,
    z: 4 + (0.62 + 1.1 * open) * j,
    r: -(1.08 + (0.16 + 0.36 * open) * j),
  };
}

const easeOutExpo = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);

const HOLD = 900; // closed book on screen
const OPEN = 800; // book eases open
const RIFFLE = 2100; // one riffle round the ring
const BURST = 260; // pages leave the closed book
const TURN = 650; // one page turn on next / previous

export function BookShelf({ books }: { books: ShelfBook[] }) {
  const n = books.length;
  const root = useRef<HTMLDivElement>(null);
  const orbit = useRef<HTMLDivElement>(null);
  const cards = useRef<(HTMLDivElement | null)[]>([]);
  const faces = useRef<(HTMLDivElement | null)[]>([]);
  const st = useRef({
    o: 0, // ring offset in slots; book i sits at p = i - o
    from: 0,
    to: 0,
    t0: 0,
    dur: 0,
    intro: true,
    introStart: 0,
    k: 1,
    raf: 0,
    reduced: false,
    drag: null as null | { x: number; o: number; lastX: number; lastT: number; v: number },
  });
  const [front, setFront] = useState(0);
  const [announce, setAnnounce] = useState('');

  const paint = useCallback(
    (poses: Pose[]) => {
      const { k } = st.current;
      for (let i = 0; i < n; i++) {
        const c = cards.current[i];
        const f = faces.current[i];
        const p = poses[i]!;
        if (c) c.style.transform = `translate3d(${(p.x * k).toFixed(2)}px,0,${(p.z * k).toFixed(2)}px)`;
        if (f) f.style.transform = `rotateY(${p.r.toFixed(3)}deg)`;
      }
    },
    [n],
  );

  const ringPoses = useCallback(() => {
    const { o } = st.current;
    return Array.from({ length: n }, (_, i) => ringPose(i - o, n));
  }, [n]);

  const endIntro = useCallback(() => {
    const s = st.current;
    s.intro = false;
    orbit.current?.classList.remove('shelf__orbit--intro');
  }, []);

  const frame = useCallback(
    (now: number) => {
      const s = st.current;
      s.raf = 0;
      if (s.intro) {
        const t = now - s.introStart;
        if (t < HOLD + OPEN) {
          const open = t < HOLD ? 0 : easeInOutCubic((t - HOLD) / OPEN);
          paint(Array.from({ length: n }, (_, i) => pilePose(i, open)));
        } else {
          orbit.current?.classList.remove('shelf__orbit--intro');
          const u = Math.min(1, (t - HOLD - OPEN) / RIFFLE);
          s.o = -n * (1 - easeInOutCubic(u)); // one full round, ending with book 0 in front
          const w = easeOutCubic(Math.min(1, (t - HOLD - OPEN) / BURST));
          paint(
            ringPoses().map((r, i) => {
              if (w >= 1) return r;
              const pile = pilePose(i, 1);
              return {
                x: pile.x + (r.x - pile.x) * w,
                z: pile.z + (r.z - pile.z) * w,
                r: pile.r + (r.r - pile.r) * w,
              };
            }),
          );
          if (u >= 1) {
            s.o = s.from = s.to = 0;
            endIntro();
            return;
          }
        }
        s.raf = requestAnimationFrame(frame);
        return;
      }
      if (!s.drag) {
        const u = s.dur ? Math.min(1, (now - s.t0) / s.dur) : 1;
        s.o = s.from + (s.to - s.from) * easeOutExpo(u);
        if (u < 1) s.raf = requestAnimationFrame(frame);
      }
      paint(ringPoses());
    },
    [endIntro, n, paint, ringPoses],
  );

  const kick = useCallback(() => {
    if (!st.current.raf) st.current.raf = requestAnimationFrame(frame);
  }, [frame]);

  const goTo = useCallback(
    (target: number, user: boolean) => {
      const s = st.current;
      if (s.intro) {
        // a tap during the intro skips the rest of it
        s.o = Math.round(s.o);
        endIntro();
      }
      s.from = s.o;
      s.to = target;
      s.t0 = performance.now();
      s.dur = s.reduced ? 0 : TURN;
      const idx = mod(Math.round(target), n);
      setFront(idx);
      if (user) setAnnounce(`${books[idx]?.title} by ${books[idx]?.author}`);
      kick();
    },
    [books, endIntro, kick, n],
  );

  // measure, honour reduced motion, start the intro
  useEffect(() => {
    const s = st.current;
    const el = root.current;
    s.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const measure = () => {
      const w = el?.querySelector<HTMLElement>('.shelf__book')?.offsetWidth ?? BASE_W;
      s.k = w / BASE_W;
      kick();
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (el) ro.observe(el);
    if (s.reduced) endIntro();
    else s.introStart = performance.now();
    kick();
    return () => {
      ro.disconnect();
      cancelAnimationFrame(s.raf);
      s.raf = 0;
    };
  }, [endIntro, kick]);

  const step = (d: number) => goTo(Math.round(st.current.to) + d, true);

  // drag or swipe turns the ring
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const s = st.current;
    if (s.intro) goTo(Math.round(s.o), false);
    s.drag = { x: e.clientX, o: s.o, lastX: e.clientX, lastT: performance.now(), v: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const s = st.current;
    if (!s.drag) return;
    const now = performance.now();
    s.drag.v = (e.clientX - s.drag.lastX) / Math.max(1, now - s.drag.lastT);
    s.drag.lastX = e.clientX;
    s.drag.lastT = now;
    s.o = s.drag.o - (e.clientX - s.drag.x) / (70 * s.k);
    kick();
  };
  const onPointerUp = () => {
    const s = st.current;
    if (!s.drag) return;
    const flick = -s.drag.v * 3; // px per ms, as slots
    s.drag = null;
    const target = Math.round(s.o + flick);
    goTo(target, target !== Math.round(s.from));
  };

  return (
    <div
      ref={root}
      className="shelf"
      role="group"
      aria-roledescription="carousel"
      aria-label="Classics on Arpedia"
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') step(1);
        if (e.key === 'ArrowLeft') step(-1);
      }}
    >
      <button
        type="button"
        className="shelf__arrow shelf__arrow--prev"
        aria-label="Previous book"
        onClick={() => step(-1)}
      >
        <svg viewBox="0 0 12 24" aria-hidden>
          <path d="M10 2 2 12l8 10" />
        </svg>
      </button>
      <div
        className="shelf__view"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div ref={orbit} className="shelf__orbit shelf__orbit--intro">
          <div className="shelf__book">
            {books.map((b, i) => {
              const p = pilePose(i, 0);
              return (
                <div
                  key={b.src}
                  ref={(el) => {
                    cards.current[i] = el;
                  }}
                  className="shelf__card"
                  style={{ transform: `translate3d(${p.x}px,0,${p.z}px)` }}
                >
                  <div
                    ref={(el) => {
                      faces.current[i] = el;
                    }}
                    className="shelf__face"
                    style={{ transform: `rotateY(${p.r}deg)` }}
                  >
                    <img
                      src={b.src}
                      alt={i === front ? `${b.title} by ${b.author}` : ''}
                      width={484}
                      height={726}
                      loading="eager"
                      fetchPriority={i === 0 ? 'high' : 'auto'}
                      draggable={false}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <button
        type="button"
        className="shelf__arrow shelf__arrow--next"
        aria-label="Next book"
        onClick={() => step(1)}
      >
        <svg viewBox="0 0 12 24" aria-hidden>
          <path d="M2 2l8 10-8 10" />
        </svg>
      </button>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}
