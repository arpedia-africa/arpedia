'use client';

import { useEffect } from 'react';

/**
 * Scroll motion for the home page. Content is server-rendered and visible without JS; this only adds
 * how it arrives (DESIGN.md Motion: content is always visible, motion only enhances).
 * - [data-reveal]: fades and rises in once it enters the viewport.
 * - [data-count]: counts up to its final text the first time it is seen.
 * - [data-step]: the story step nearest the middle of the screen becomes active, and the pinned phone
 *   shows the matching [data-screen].
 */
export function HomeMotion() {
  useEffect(() => {
    const root = document.documentElement;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!('IntersectionObserver' in window)) {
      root.classList.remove('js');
      return;
    }

    const reveal = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.classList.add('in');
          reveal.unobserve(e.target);
        }
      },
      { rootMargin: '0px 0px -10% 0px', threshold: 0.12 },
    );
    document.querySelectorAll('[data-reveal]').forEach((el) => reveal.observe(el));

    const counters = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          counters.unobserve(e.target);
          countUp(e.target as HTMLElement, reduce);
        }
      },
      { threshold: 0.6 },
    );
    document.querySelectorAll<HTMLElement>('[data-count]').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.top < window.innerHeight && r.bottom > 0) return; // already on screen: keep the final value
      el.textContent = format(el, 0);
      counters.observe(el);
    });

    const steps = Array.from(document.querySelectorAll<HTMLElement>('[data-step]'));
    const screens = Array.from(document.querySelectorAll<HTMLElement>('[data-screen]'));
    const activate = (i: string) => {
      steps.forEach((s) => s.classList.toggle('on', s.dataset.step === i));
      screens.forEach((s) => s.classList.toggle('on', s.dataset.screen === i));
    };
    const story = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting) activate((e.target as HTMLElement).dataset.step ?? '0');
      },
      { rootMargin: '-45% 0px -45% 0px' },
    );
    steps.forEach((s) => story.observe(s));

    const header = document.querySelector('.site-header');
    const onScroll = () => header?.classList.toggle('scrolled', window.scrollY > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      reveal.disconnect();
      counters.disconnect();
      story.disconnect();
      window.removeEventListener('scroll', onScroll);
    };
  }, []);
  return null;
}

/** data-to is the final number; data-prefix, data-suffix and data-dp (decimal places) shape the text. */
function format(el: HTMLElement, n: number) {
  const dp = Number(el.dataset.dp ?? 0);
  return `${el.dataset.prefix ?? ''}${n.toFixed(dp)}${el.dataset.suffix ?? ''}`;
}

function countUp(el: HTMLElement, reduce: boolean) {
  const to = Number(el.dataset.to ?? 0);
  if (reduce) {
    el.textContent = format(el, to);
    return;
  }
  const start = performance.now();
  const ms = 1100;
  const tick = (now: number) => {
    const t = Math.min(1, (now - start) / ms);
    const eased = 1 - Math.pow(1 - t, 4);
    el.textContent = format(el, to * eased);
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
