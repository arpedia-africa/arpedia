/**
 * Arranging a book's chapters (flows 11 and 12): the edits the app and the admin console record, and
 * what the chapter list looks like after each one. `applyEdits` in packages/convert replays the same
 * edits on the book itself.
 */

/** `ord` (and `to`) are places in the list as it stands when the edit is reached. */
export type ChapterEdit =
  | { op: 'rename'; ord: number; title: string }
  | { op: 'merge_up'; ord: number }
  /** Take the chapter out and put it back at place `to`. */
  | { op: 'move'; ord: number; to: number }
  | { op: 'remove'; ord: number }
  /** Paragraph `at` (1 or more) and everything after it become a new chapter called `title`. */
  | { op: 'split'; ord: number; at: number; title: string };

export interface OutlinePara {
  text: string;
  words: number;
}

export interface OutlineChapter {
  /** Stays with the chapter through every edit (list keys, "which chapter is open"). */
  key: string;
  title: string;
  /** A title page, dedication or other opening page: not counted as a chapter. */
  front: boolean;
  words: number;
  paras: OutlinePara[];
}

/** The parts of a book's working copy (packages/convert `WorkCopy`) that a chapter list needs. */
export interface OutlineSource {
  chapters: {
    title: string;
    front?: string | boolean | null;
    words: number;
    blocks: { text: string; words: number; sceneBreak?: boolean; images?: unknown[] }[];
  }[];
  anchors: { uids: string[] };
}

/** The chapter list to arrange, from a book's working copy. */
export const chapterOutline = (work: OutlineSource): OutlineChapter[] =>
  work.chapters.map((c, i) => ({
    key: work.anchors.uids[i] ?? String(i),
    title: c.title.trim(),
    front: !!c.front,
    words: c.words,
    paras: c.blocks.map((b) => ({
      text: b.sceneBreak ? '* * *' : b.text.trim() || (b.images?.length ? '[Picture]' : ''),
      words: b.words,
    })),
  }));

const words = (paras: OutlinePara[]) => paras.reduce((n, p) => n + p.words, 0);

/** The list after one edit, or null when the edit can't be made (the same limits as `applyEdits`). */
export function arrangeChapters(list: OutlineChapter[], e: ChapterEdit): OutlineChapter[] | null {
  const c = list[e.ord];
  if (!c) return null;
  const next = [...list];
  switch (e.op) {
    case 'rename':
      if (!e.title.trim()) return null;
      next[e.ord] = { ...c, title: e.title };
      return next;
    case 'merge_up': {
      const up = list[e.ord - 1];
      if (!up) return null;
      next.splice(e.ord - 1, 2, { ...up, words: up.words + c.words, paras: [...up.paras, ...c.paras] });
      return next;
    }
    case 'move':
      if (e.to < 0 || e.to >= list.length || e.to === e.ord) return null;
      next.splice(e.ord, 1);
      next.splice(e.to, 0, c);
      return next;
    case 'remove':
      if (!list.some((x, i) => i !== e.ord && !x.front)) return null;
      next.splice(e.ord, 1);
      return next;
    case 'split': {
      if (e.at < 1 || e.at >= c.paras.length || !e.title.trim()) return null;
      const [top, rest] = [c.paras.slice(0, e.at), c.paras.slice(e.at)];
      next.splice(
        e.ord,
        1,
        { ...c, words: words(top), paras: top },
        { key: `${c.key}/${e.at}`, title: e.title, front: false, words: words(rest), paras: rest },
      );
      return next;
    }
  }
}

/** The list after every edit in order. Undo is replaying all but the last. */
export const replayEdits = (list: OutlineChapter[], edits: ChapterEdit[]) =>
  edits.reduce((l, e) => arrangeChapters(l, e) ?? l, list);
