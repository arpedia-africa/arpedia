// Staff edits while a book waits for review (docs/prd/12-book-pipeline.md rule 35a): the console sends
// the chapters as they should be, naming the paragraphs it kept and the ones it rewrote. The Worker
// builds the next working copy from the stored one, so nothing the browser didn't change is taken from
// it, and everything it did change goes through the same sanitiser as an upload.
import { countWords, fingerprint, newParaId } from '@arpedia/core';
import { Element, Text } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import { textOf } from './epub';
import { normalizeHtml } from './normalize';
import { sanitizeHtml } from './sanitize';
import type { WorkBlock, WorkChapter } from './verify';
import { FixError, repack, type WorkCopy } from './work';

/** `id` alone keeps that paragraph as it is; with `html` it is rewritten; `html` alone is new. */
export interface ReviewBlock {
  id?: string;
  html?: string;
}
export interface ReviewChapter {
  /** The chapter's uid; absent for a new one. */
  uid?: string;
  title: string;
  blocks: ReviewBlock[];
}

/** The details staff can change in review. `original_author` is there for classics only. */
export interface ReviewDetails {
  title: string;
  subtitle: string;
  description: string;
  genres: string[];
  age: string;
  content_notes: string[];
  original_author?: string;
}

/**
 * The details a revision has now: its own, else the book's. The page shows these and the Worker
 * compares with these, so clearing a field that came from the book counts as a change.
 */
export function reviewDetails(
  rev: { meta: unknown; age_rating: string | null; content_notes: string[] | null },
  book: {
    title: string;
    subtitle: string | null;
    description: string | null;
    genres: string[] | null;
    is_classic: boolean;
    original_author: string | null;
  },
): ReviewDetails {
  const meta = (rev.meta ?? {}) as Record<string, unknown>;
  const said = (k: string) => (typeof meta[k] === 'string' ? (meta[k] as string) : undefined);
  // Older uploads kept the notes as one string.
  const notes = meta.content_notes ?? rev.content_notes ?? [];
  return {
    title: said('title') ?? book.title,
    subtitle: said('subtitle') ?? book.subtitle ?? '',
    description: said('description') ?? book.description ?? '',
    genres: Array.isArray(meta.genres) ? meta.genres.map(String) : (book.genres ?? []),
    age: said('age') ?? rev.age_rating ?? '',
    content_notes: (Array.isArray(notes) ? notes.map(String) : String(notes).split(','))
      .map((n) => n.trim())
      .filter(Boolean),
    ...(book.is_classic ? { original_author: said('original_author') ?? book.original_author ?? '' } : {}),
  };
}

type Image = NonNullable<WorkBlock['images']>[number];
const BLOCK = new Set(['p', 'h3', 'blockquote', 'ul', 'ol', 'div', 'figure', 'hr']);

const images = (el: Element, out: Element[] = []): Element[] => {
  if (el.name === 'img') out.push(el);
  for (const c of el.children) if (c instanceof Element) images(c, out);
  return out;
};

/** One paragraph from the editor, cleaned and counted. Null when nothing is left of it. */
export function editedBlock(html: string, known: Map<string, Image>): WorkBlock | null {
  // Chapter titles are kept apart from the text, so a big heading inside it is a subheading.
  const typed = normalizeHtml(html.replace(/<(\/?)h[1-6]\b/gi, '<$1h3'));
  let clean = sanitizeHtml(typed, { image: (src) => (known.has(src) ? src : null) }).html.trim();
  const top = () =>
    parseDocument(clean).children.filter((n) => !(n instanceof Text && !n.data.trim())) as (Element | Text)[];
  let nodes = top();
  if (!nodes.length) return null;
  const isBlock = (n: Element | Text) => n instanceof Element && BLOCK.has(n.name);
  if (nodes.length > 1 || !isBlock(nodes[0]!)) {
    const tag = nodes.some(isBlock) ? 'div' : 'p';
    clean = `<${tag}>${clean}</${tag}>`;
    nodes = top();
  }
  const el = nodes[0] as Element;
  const text = textOf([el]);
  const pics = images(el).map((i) => ({ ...known.get(i.attribs.src!)!, alone: !text }));
  const sceneBreak =
    (el.name === 'div' && !!el.attribs.class?.split(' ').includes('scene-break')) || el.name === 'hr';
  if (!text && !pics.length && !sceneBreak) return null;
  return {
    html: el.name === 'hr' ? '<div class="scene-break"></div>' : clean,
    text,
    words: countWords(text),
    ...(sceneBreak ? { sceneBreak: true } : {}),
    ...(pics.length ? { images: pics } : {}),
  };
}

/** The working copy the console's chapters come to. Throws FixError for a list that makes no book. */
export async function applyReview(work: WorkCopy, chapters: ReviewChapter[]): Promise<WorkCopy> {
  const held = new Map<string, { block: WorkBlock; fp: string; story: boolean }>();
  const known = new Map<string, Image>();
  work.chapters.forEach((c, i) =>
    c.blocks.forEach((block, j) => {
      held.set(work.anchors.ids[i]![j]!, { block, fp: work.anchors.fps[i]![j]!, story: !c.front });
      for (const img of block.images ?? []) known.set(img.path, img);
    }),
  );
  const usedParas = new Set<string>();
  const usedChapters = new Set<string>();
  const next: WorkChapter[] = [];
  const anchors: WorkCopy['anchors'] = { ...work.anchors, uids: [], ids: [], fps: [] };
  for (const c of chapters) {
    const title = c.title.trim().slice(0, 200);
    if (!title) throw new FixError('Every chapter needs a title.');
    const at = c.uid ? work.anchors.uids.indexOf(c.uid) : -1;
    if (c.uid && (at < 0 || usedChapters.has(c.uid)))
      throw new FixError('The chapters changed meanwhile. Reload to see them.');
    if (c.uid) usedChapters.add(c.uid);
    const blocks: WorkBlock[] = [];
    const ids: string[] = [];
    const fps: string[] = [];
    for (const b of c.blocks) {
      const old = b.id !== undefined && !usedParas.has(b.id) ? held.get(b.id) : undefined;
      // Opening pages are free and don't count towards the length or price.
      if (old?.story && work.chapters[at]?.front)
        throw new FixError(`“${title}” is an opening page, so story text can’t go in it.`);
      if (b.html === undefined) {
        if (!old) throw new FixError('The text changed meanwhile. Reload to see it.');
        usedParas.add(b.id!);
        blocks.push(old.block);
        ids.push(b.id!);
        fps.push(old.fp);
        continue;
      }
      const block = editedBlock(b.html, known);
      if (!block) continue;
      // A rewritten paragraph keeps its id, so readers' places and highlights follow it.
      const id = old ? b.id! : newParaId();
      usedParas.add(id);
      blocks.push(block);
      ids.push(id);
      fps.push(await fingerprint(block.text || block.html));
    }
    if (!blocks.length) throw new FixError(`“${title}” has no text left. Remove the chapter instead.`);
    const old = work.chapters[at];
    next.push({
      ...(old ?? {
        kind: 'chapter',
        parentOrd: null,
        front: null,
        words: 0,
        wordsBefore: 0,
        imagePages: 0,
        pages: 0,
        priceCredits: 0,
      }),
      title,
      titled: !old || old.titled || old.title.trim() !== title,
      blocks,
    });
    anchors.uids.push(c.uid ?? crypto.randomUUID());
    anchors.ids.push(ids);
    anchors.fps.push(fps);
  }
  if (!next.some((c) => !c.front)) throw new FixError('A book needs at least one chapter.');
  const arranged = anchors.uids.join() !== work.anchors.uids.join();
  return repack(work, next, anchors, arranged);
}

const quoted = (t: string) => `“${t.trim() || 'Untitled chapter'}”`;

/**
 * What changed between two copies, in plain words, for the audit log, the review page and the author.
 * Worked out from the copies, never taken from the browser.
 */
export function reviewChanges(before: WorkCopy, after: WorkCopy): string[] {
  const place = (w: WorkCopy) =>
    new Map(w.anchors.ids.flatMap((ids, i) => ids.map((id) => [id, i] as const)));
  const [was, now] = [place(before), place(after)];
  const html = (w: WorkCopy, at: Map<string, number>, id: string) => {
    const i = at.get(id)!;
    return w.chapters[i]!.blocks[w.anchors.ids[i]!.indexOf(id)]!.html;
  };
  const out: string[] = [];
  const uidsBefore = new Set(before.anchors.uids);
  const uidsAfter = new Set(after.anchors.uids);

  after.anchors.uids.forEach((uid, i) => {
    const c = after.chapters[i]!;
    const old = before.anchors.uids.indexOf(uid);
    if (old >= 0 && before.chapters[old]!.title.trim() !== c.title.trim())
      out.push(`Renamed ${quoted(before.chapters[old]!.title)} to ${quoted(c.title)}`);
  });
  before.anchors.uids.forEach((uid, i) => {
    if (uidsAfter.has(uid)) return;
    const to = before.anchors.ids[i]!.map((id) => now.get(id)).find((x) => x !== undefined);
    const name = quoted(before.chapters[i]!.title);
    out.push(to === undefined ? `Removed ${name}` : `Joined ${name} to ${quoted(after.chapters[to]!.title)}`);
  });
  after.anchors.uids.forEach((uid, i) => {
    if (uidsBefore.has(uid)) return;
    const from = after.anchors.ids[i]!.map((id) => was.get(id)).find((x) => x !== undefined);
    const name = quoted(after.chapters[i]!.title);
    out.push(
      from === undefined ? `Added ${name}` : `Split ${quoted(before.chapters[from]!.title)} to make ${name}`,
    );
  });

  // Kept chapters whose place among the kept ones changed: the fewest that explain the new order.
  const kept = after.anchors.uids.filter((u) => uidsBefore.has(u));
  const order = kept.map((u) => before.anchors.uids.indexOf(u));
  const best = order.map(() => 1);
  const prev = order.map(() => -1);
  order.forEach((x, i) => {
    for (let j = 0; j < i; j++)
      if (order[j]! < x && best[j]! + 1 > best[i]!) [best[i], prev[i]] = [best[j]! + 1, j];
  });
  const stay = new Set<number>();
  for (let i = best.indexOf(Math.max(0, ...best)); i >= 0; i = prev[i]!) stay.add(i);
  const moved = kept.filter((_, i) => !stay.has(i));
  if (moved.length > 3) out.push(`Moved ${moved.length} chapters`);
  else
    for (const u of moved) out.push(`Moved ${quoted(after.chapters[after.anchors.uids.indexOf(u)]!.title)}`);

  after.anchors.ids.forEach((ids, i) => {
    const edited = ids.some((id) => !was.has(id) || html(before, was, id) !== html(after, now, id));
    // Paragraphs taken out of a chapter that is still here.
    const uid = after.anchors.uids[i]!;
    const old = before.anchors.uids.indexOf(uid);
    const cut = old >= 0 && before.anchors.ids[old]!.some((id) => !now.has(id));
    const added = !uidsBefore.has(uid) && !ids.some((id) => was.has(id));
    if ((edited || cut) && !added) out.push(`Edited the text of ${quoted(after.chapters[i]!.title)}`);
  });
  return [...new Set(out)];
}
