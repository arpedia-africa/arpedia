// The review page's editor state (flow 12 rule 35a), without any browser parts so it can be tested:
// the book as staff have changed it so far, what to send the Worker, and the red and green comparison
// with the author's version. The Worker builds the book again from ids, so only rewritten paragraphs
// travel (packages/convert `applyReview`).
import type { ReviewChapter } from '@arpedia/convert';
import { countWords } from '@arpedia/core';

export interface Block {
  /** The paragraph's id in the working copy; absent for one typed here. */
  id?: string;
  html: string;
  edited: boolean;
  /** Pictures and scene breaks: moved or removed whole, never typed in. */
  locked: boolean;
}
export interface Chapter {
  key: string;
  /** The chapter's uid; absent for one made here. */
  uid?: string;
  title: string;
  front: boolean;
  blocks: Block[];
}
/** The author's version: its order, and the text of the paragraphs that differ from the saved copy. */
export interface AuthorCopy {
  chapters: { uid: string; ids: string[] }[];
  html: Record<string, string>;
}

/** The details staff can change here. `original_author` is there for classics only. */
export interface Details {
  title: string;
  subtitle: string;
  description: string;
  genres: string[];
  age: string;
  content_notes: string[];
  original_author?: string;
}

/** One line of "Your changes" that is not saved yet. */
export interface Entry {
  text: string;
  /** Changes in a row to the same thing (typing in one chapter, the details) are one line and one undo. */
  group?: string;
}
interface Snap {
  chapters: Chapter[];
  details: Details;
  log: Entry[];
  open: string;
}
export interface Desk extends Snap {
  hist: Snap[];
  /** Goes up when the chapter on screen must be drawn again; typing never does that. */
  epoch: number;
}

export const newDesk = (chapters: Chapter[], details: Details, open: string): Desk => ({
  chapters,
  details,
  open,
  log: [],
  hist: [],
  epoch: 0,
});

/** One change made, with the state before it kept for Undo. */
export function change(d: Desk, entry: Entry, next: Partial<Pick<Snap, 'chapters' | 'details' | 'open'>>): Desk {
  const typing = entry.group !== undefined;
  const same = typing && d.log.at(-1)?.group === entry.group;
  const { hist, epoch, ...snap } = d;
  return {
    ...snap,
    ...next,
    log: [...(same ? d.log.slice(0, -1) : d.log), entry],
    hist: same ? hist : [...hist, snap],
    epoch: typing ? epoch : epoch + 1,
  };
}
export function undo(d: Desk): Desk {
  const last = d.hist.at(-1);
  return last ? { ...last, hist: d.hist.slice(0, -1), epoch: d.epoch + 1 } : d;
}

const DETAIL_NAMES: Record<keyof Details, string> = {
  title: 'title',
  subtitle: 'subtitle',
  description: 'description',
  genres: 'genres',
  age: 'age rating',
  content_notes: 'content notes',
  original_author: 'original author',
};
/** Only the details that differ. */
export function detailChanges(was: Details, now: Details): Partial<Details> {
  const keys = (Object.keys(DETAIL_NAMES) as (keyof Details)[]).filter(
    k => JSON.stringify(was[k] ?? '') !== JSON.stringify(now[k] ?? ''),
  );
  return Object.fromEntries(keys.map(k => [k, now[k]]));
}
export const detailText = (changed: Partial<Details>) =>
  `Changed the ${(Object.keys(changed) as (keyof Details)[]).map(k => DETAIL_NAMES[k]).join(', ')}`;

export const SCENE_BREAK = '<div class="scene-break"></div>';
export const plain = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' })[e]!)
    .replace(/\s+/g, ' ')
    .trim();
export const wordsIn = (blocks: Block[]) => blocks.reduce((n, b) => n + countWords(plain(b.html)), 0);
export const newChapterKey = (from: string, title: string) => `${from}/${title}/${Math.random().toString(36).slice(2, 8)}`;

/** The chapters after a change, or null when it can't be made. */
export function moveChapter(list: Chapter[], i: number, to: number): Chapter[] | null {
  if (!list[i] || to < 0 || to >= list.length || to === i) return null;
  const next = [...list];
  next.splice(to, 0, ...next.splice(i, 1));
  return next;
}
export function removeChapter(list: Chapter[], i: number): Chapter[] | null {
  return list.some((c, j) => j !== i && !c.front) ? list.filter((_, j) => j !== i) : null;
}
export function joinChapter(list: Chapter[], i: number): Chapter[] | null {
  const [up, c] = [list[i - 1], list[i]];
  if (!up || !c) return null;
  return [...list.slice(0, i - 1), { ...up, blocks: [...up.blocks, ...c.blocks] }, ...list.slice(i + 1)];
}
/** Paragraph `at` and everything after it become a new chapter. */
export function splitChapter(list: Chapter[], i: number, at: number, title: string): Chapter[] | null {
  const c = list[i];
  if (!c || at < 1 || at >= c.blocks.length || !title.trim()) return null;
  const rest = { key: newChapterKey(c.key, title), title: title.trim(), front: false, blocks: c.blocks.slice(at) };
  return [...list.slice(0, i), { ...c, blocks: c.blocks.slice(0, at) }, rest, ...list.slice(i + 1)];
}

/** What the Worker needs: every chapter in order, with the text of rewritten paragraphs only. */
export const toSend = (list: Chapter[]): ReviewChapter[] =>
  list.map(c => ({
    ...(c.uid ? { uid: c.uid } : {}),
    title: c.title,
    blocks: c.blocks.map(b => ({ ...(b.id ? { id: b.id } : {}), ...(b.edited || !b.id ? { html: b.html } : {}) })),
  }));

export interface DiffLine {
  kind: 'same' | 'del' | 'ins';
  html: string;
}

/**
 * One chapter beside the author's version, paragraph by paragraph. A paragraph that only moved to
 * another chapter is not a change of text; one no chapter has any more shows where it used to be.
 */
export function compareChapter(chapter: Chapter, all: Chapter[], saved: Map<string, string>, author: AuthorCopy): DiffLine[] {
  const theirs = new Set(author.chapters.flatMap(c => c.ids));
  const was = (id: string) => author.html[id] ?? saved.get(id) ?? '';
  const here = new Set(all.flatMap(c => c.blocks.flatMap(b => (b.id && b.html ? [b.id] : []))));
  const gone = new Map<string, string[]>();
  for (const c of author.chapters) {
    let last = `start:${c.uid}`;
    for (const id of c.ids) {
      if (here.has(id)) last = id;
      else gone.set(last, [...(gone.get(last) ?? []), id]);
    }
  }
  const out: DiffLine[] = [];
  const cut = (after: string) => {
    for (const id of gone.get(after) ?? []) out.push({ kind: 'del', html: was(id) });
  };
  if (chapter.uid) cut(`start:${chapter.uid}`);
  for (const b of chapter.blocks) {
    const old = b.id !== undefined && theirs.has(b.id) ? was(b.id) : null;
    if (old === b.html) out.push({ kind: 'same', html: b.html });
    else {
      if (old !== null) out.push({ kind: 'del', html: old });
      if (b.locked || plain(b.html)) out.push({ kind: 'ins', html: b.html });
    }
    if (b.id) cut(b.id);
  }
  return out;
}

/** The chapter's text as the author sent it (and nothing else changed): no comparison to offer. */
export const sameAsAuthor = (lines: DiffLine[]) => lines.every(l => l.kind === 'same');
