import { sanitizeHtml, type WorkCopy } from '@arpedia/convert';
import type { AuthorCopy, Chapter } from './edit';

/**
 * A stored paragraph as the page may show it. The Worker cleaned it when it was saved; it goes into the
 * page as HTML, so it is cleaned again here. Pictures load from the signed link.
 */
const show = (html: string, imagesUrl: string) =>
  sanitizeHtml(html, { image: src => imagesUrl + src.split('/').map(encodeURIComponent).join('/') }).html;

/** The working copy as the editor's chapters. */
export const toChapters = (work: WorkCopy, imagesUrl: string): Chapter[] =>
  work.chapters.map((c, i) => ({
    key: work.anchors.uids[i]!,
    uid: work.anchors.uids[i]!,
    title: c.title.trim(),
    front: !!c.front,
    blocks: c.blocks.map((b, j) => ({
      id: work.anchors.ids[i]![j]!,
      html: show(b.html, imagesUrl),
      edited: false,
      locked: !!b.sceneBreak || !!b.images?.length,
    })),
  }));

/** The author's version, with only the paragraphs that are different or gone in the saved copy. */
export function toAuthorCopy(author: WorkCopy, saved: WorkCopy, imagesUrl: string): AuthorCopy {
  const now = new Map(saved.chapters.flatMap((c, i) => c.blocks.map((b, j) => [saved.anchors.ids[i]![j]!, b.html] as const)));
  const html: Record<string, string> = {};
  author.chapters.forEach((c, i) =>
    c.blocks.forEach((b, j) => {
      const id = author.anchors.ids[i]![j]!;
      if (now.get(id) !== b.html) html[id] = show(b.html, imagesUrl);
    }),
  );
  return { chapters: author.anchors.uids.map((uid, i) => ({ uid, ids: author.anchors.ids[i]! })), html };
}
