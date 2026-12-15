'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type ShelfBook = { src: string; title: string; author: string };

type Phase = 'intro' | 'fan' | 'shelf';

/** Where each book sits. Slot 0 is the book facing the reader; slots 1.. are the leaning stack. */
function place(slot: number, phase: Phase, count: number): React.CSSProperties {
  return { ...pose(slot, phase, count), ['--s' as string]: slot };
}

function pose(slot: number, phase: Phase, count: number): React.CSSProperties {
  if (phase === 'intro') {
    // Everything hides squarely behind the first book, which sways on its own.
    return { transform: `translate3d(0,0,${-slot * 2}px)`, opacity: 1, zIndex: count - slot };
  }
  if (phase === 'fan') {
    // The riffle: books spread out across the stage before they settle.
    const spread = slot - (count - 1) / 2;
    return {
      transform: `translate3d(calc(var(--fan) * ${spread}), -6px, ${-slot * 3}px) rotateY(48deg)`,
      opacity: 1,
      zIndex: count - slot,
    };
  }
  if (slot === 0) {
    return { transform: 'translate3d(var(--front-x),0,40px) rotateY(-8deg)', opacity: 1, zIndex: count + 1 };
  }
  const k = slot - 1;
  const shown = k < 7;
  return {
    transform: `translate3d(calc(var(--stack-x) - var(--step) * ${k}), 0, ${-k * 22}px) rotateY(60deg)`,
    opacity: shown ? 1 : 0,
    zIndex: count - slot,
  };
}

export function BookShelf({ books, interval = 3600 }: { books: ShelfBook[]; interval?: number }) {
  const [phase, setPhase] = useState<Phase>('intro');
  const [first, setFirst] = useState(0); // index of the book facing the reader
  const [announce, setAnnounce] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const paused = useRef(false);
  const n = books.length;

  const go = useCallback(
    (step: number, user = false) => {
      setFirst((f) => {
        const next = (f + step + n) % n;
        if (user) setAnnounce(`${books[next]?.title} by ${books[next]?.author}`);
        return next;
      });
    },
    [books, n],
  );

  // Intro: sway alone, riffle open, settle. Reduced motion goes straight to the shelf.
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setPhase('shelf');
      return;
    }
    const a = window.setTimeout(() => setPhase('fan'), 1900);
    const b = window.setTimeout(() => setPhase('shelf'), 2600);
    return () => {
      window.clearTimeout(a);
      window.clearTimeout(b);
    };
  }, []);

  // Autoplay once settled; pauses on hover or focus, off screen, or in a background tab.
  useEffect(() => {
    if (phase !== 'shelf') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const el = root.current;
    let visible = true;
    const io = new IntersectionObserver(([e]) => (visible = !!e?.isIntersecting));
    if (el) io.observe(el);
    const t = window.setInterval(() => {
      if (!paused.current && visible && !document.hidden) go(1);
    }, interval);
    return () => {
      window.clearInterval(t);
      io.disconnect();
    };
  }, [phase, go, interval]);

  return (
    <div
      ref={root}
      className={`shelf shelf--${phase}`}
      role="group"
      aria-roledescription="carousel"
      aria-label="Classics on Arpedia"
      onMouseEnter={() => (paused.current = true)}
      onMouseLeave={() => (paused.current = false)}
      onFocus={() => (paused.current = true)}
      onBlur={() => (paused.current = false)}
    >
      <button
        type="button"
        className="shelf__arrow shelf__arrow--prev"
        aria-label="Previous book"
        onClick={() => go(-1, true)}
      >
        <span aria-hidden>‹</span>
      </button>
      <div className="shelf__stage">
        {books.map((b, i) => {
          const slot = (i - first + n) % n;
          return (
            <figure
              key={b.src}
              className={`book${slot === 0 ? ' book--front' : ''}`}
              style={place(slot, phase, n)}
              aria-hidden={slot !== 0}
            >
              <img
                className="book__face"
                src={b.src}
                alt={slot === 0 ? `${b.title} by ${b.author}` : ''}
                width={484}
                height={726}
                loading={i < 2 ? 'eager' : 'lazy'}
                fetchPriority={i === 0 ? 'high' : 'auto'}
                draggable={false}
              />
              <span className="book__pages" />
              <span className="book__back" />
            </figure>
          );
        })}
      </div>
      <button
        type="button"
        className="shelf__arrow shelf__arrow--next"
        aria-label="Next book"
        onClick={() => go(1, true)}
      >
        <span aria-hidden>›</span>
      </button>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}
