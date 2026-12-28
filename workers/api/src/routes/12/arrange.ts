// Arranging the chapters of a live book (owner request, 28 Dec 2026): its author or a Publisher moves,
// renames, joins, splits or removes chapters. The changes are made on a copy of the text readers have
// now, kept as a new draft revision; POST /v1/books/submit then seals it and sends it to review like
// any update. Readers keep the live revision until a Publisher publishes the new one.
//   POST /v1/books/arrange {book_id, base_revision_id, edits, meta?} → {revision_id, revision_no, words, …}
// The chapters and paragraphs to edit come from POST /v1/books/preview-url for the live revision.
import type { Json } from '@arpedia/core';
import { TEXT_CHECKS, applyEdits, checkChapters, type WorkCopy } from '@arpedia/convert';
import { Hono } from 'hono';
import { z } from 'zod';
import { serviceDb } from '../../db';
import type { AppEnv } from '../../env';
import { rpcError } from './http';
import { countsPayload, loadWork, locateFlags, workPrefix } from './pipeline';
import { isPublisher } from './staff';
import { copyWork } from './staff-edit';

const ord = z.number().int().min(0);
const title = z.string().trim().min(1).max(200);
/** The chapter edits of /confirm and /arrange, replayed in order by `applyEdits`. */
export const ChapterEdits = z
  .array(
    z.discriminatedUnion('op', [
      z.object({ op: z.literal('rename'), ord, title }),
      z.object({ op: z.literal('merge_up'), ord: z.number().int().min(1) }),
      z.object({ op: z.literal('move'), ord, to: ord }),
      z.object({ op: z.literal('remove'), ord }),
      z.object({ op: z.literal('split'), ord, at: z.number().int().min(1), title }),
    ]),
  )
  .max(500);

/**
 * The text checks on an edited chapter list. A classic needs no copyright page: the text is in the
 * public domain.
 */
export const textFlags = (work: WorkCopy, classic: boolean) =>
  locateFlags(
    checkChapters(work.chapters, { untitledBook: work.untitledBook, tocChapters: work.tocChapters }),
    work.anchors,
  ).filter((f) => !(classic && f.check_key === 'copyright_missing'));

const Body = z.object({
  book_id: z.guid(),
  base_revision_id: z.guid(),
  edits: ChapterEdits,
  /** Publishers only (the RPC drops it for the author). */
  meta: z
    .object({
      title: z.string().trim().min(1).max(200).optional(),
      subtitle: z.string().max(200).optional(),
      description: z.string().max(5000).optional(),
      original_author: z.string().trim().max(120).optional(),
    })
    .strict()
    .default({}),
});

const arrange = new Hono<AppEnv>();

arrange.post('/', async (c) => {
  const parsed = Body.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
  const { book_id, base_revision_id, edits, meta } = parsed.data;
  if (!edits.length && !Object.keys(meta).length) return c.json({ error: 'Nothing changed yet.' }, 400);
  const db = serviceDb(c.env);
  const user = c.var.user.sub;
  const { data: book, error: be } = await db
    .from('books')
    .select('author_id, status, current_revision_id, is_classic')
    .eq('id', book_id)
    .maybeSingle();
  if (be) return rpcError(c, be);
  // open_arrangement checks all of this again; here it saves copying files for a request that can't pass.
  if (!book || (book.author_id !== user && !(await isPublisher(db, user))))
    return c.json({ error: 'not_found' }, 404);
  if (book.status !== 'live' || !book.current_revision_id)
    return c.json({ error: 'Only a live book can be arranged here.' }, 409);
  if (book.current_revision_id !== base_revision_id)
    return c.json({ error: 'This book was updated meanwhile. Open it again to see the new chapters.' }, 409);
  const { count, error: ce } = await db
    .from('book_revisions')
    .select('id', { count: 'exact', head: true })
    .eq('book_id', book_id)
    .in('status', ['draft', 'processing', 'with_desk', 'needs_fixes', 'ready_for_review', 'scheduled']);
  if (ce) return rpcError(c, ce);
  if (count) return c.json({ error: 'This book already has an update in progress.' }, 409);
  const { data: base, error: re } = await db
    .from('book_revisions')
    .select('id, work_version, sealed_work_version')
    .eq('id', base_revision_id)
    .single();
  if (re || !base) return c.json({ error: 'not_found' }, 404);

  const version = base.sealed_work_version ?? base.work_version;
  const work = await loadWork(c.env, base.id, version);
  if (!work) return c.json({ error: 'This book’s text is not available to arrange.' }, 409);
  let next: WorkCopy;
  try {
    next = applyEdits(work, edits);
  } catch {
    return c.json({ error: 'invalid_request' }, 400);
  }
  // The copy's own list of moved paragraphs was for the edition before the live one.
  next.anchors.migrations = [];

  const id = crypto.randomUUID();
  await copyWork(c.env, base.id, id, version);
  await c.env.BOOKS.put(`${workPrefix(id, version)}book.json`, JSON.stringify(next), {
    httpMetadata: { contentType: 'application/json' },
  });
  const { data, error } = await db.rpc('open_arrangement', {
    p_rev: id,
    p_book: book_id,
    p_base: base.id,
    p_actor: user,
    p_result: {
      ...countsPayload(next),
      flags: textFlags(next, book.is_classic),
      check_keys: TEXT_CHECKS,
    } as unknown as Json,
    p_meta: meta as Json,
  });
  if (error) return rpcError(c, error);
  return c.json(data as { revision_id: string; revision_no: number });
});

export default arrange;
