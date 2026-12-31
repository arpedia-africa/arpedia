// Staff arrange and edit a book while it waits for review (docs/prd/12-book-pipeline.md rules 35a, 35b).
//   POST /v1/books/review/save {revision_id, expected_version, chapters?, meta?, restore?}
//        → {work_version, changes} · the book is then packed again; it can't be approved until that is done
//   POST /v1/books/review/file-details {revision_id} → {details} · the names saved inside the upload
import type { Json } from '@arpedia/core';
import {
  FixError,
  TEXT_CHECKS,
  applyReview,
  fileDetails,
  reviewChanges,
  type WorkCopy,
} from '@arpedia/convert';
import { Hono } from 'hono';
import { z } from 'zod';
import { serviceDb } from '../../db';
import type { AppEnv } from '../../env';
import { textFlags } from './arrange';
import { rpcError } from './http';
import { countsPayload, loadWork, revision, runStage, saveWork } from './pipeline';
import { isPublisher } from './staff';

const Block = z
  .object({ id: z.string().max(40).optional(), html: z.string().max(200_000).optional() })
  .strict();
const Meta = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    subtitle: z.string().max(200).optional(),
    description: z.string().max(5000).optional(),
    genres: z.array(z.string().max(40)).min(1).max(5).optional(),
    content_notes: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    age: z.string().max(10).optional(),
    /** Classics only; the RPC drops it for other books. */
    original_author: z.string().trim().max(120).optional(),
  })
  .strict();
const SaveBody = z.object({
  revision_id: z.guid(),
  /** The working-copy version the screen showed, so two staff never overwrite each other. */
  expected_version: z.number().int().min(0),
  chapters: z
    .array(
      z.object({ uid: z.guid().optional(), title: z.string().max(200), blocks: z.array(Block).max(20_000) }),
    )
    .max(1000)
    .optional(),
  meta: Meta.default({}),
  /** Back to the text and details the author sent. */
  restore: z.boolean().default(false),
});

const META_NAMES: [keyof z.infer<typeof Meta>, string][] = [
  ['title', 'title'],
  ['subtitle', 'subtitle'],
  ['description', 'description'],
  ['genres', 'genres'],
  ['age', 'age rating'],
  ['content_notes', 'content notes'],
  ['original_author', 'original author'],
];
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');

/** Only the details that differ from what the book has, and how to say so. */
export function metaChanges(old: Record<string, unknown>, next: Record<string, unknown>) {
  const changed = META_NAMES.filter(([k]) => next[k] !== undefined && !same(next[k], old[k]));
  return {
    meta: Object.fromEntries(changed.map(([k]) => [k, next[k]])),
    text: changed.length ? `Changed the ${changed.map(([, name]) => name).join(', ')}` : null,
  };
}

const review = new Hono<AppEnv>();

review.post('/save', async (c) => {
  const body = SaveBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const { revision_id, expected_version, chapters, restore } = body.data;
  const db = serviceDb(c.env);
  const actor = c.var.user.sub;
  if (!(await isPublisher(db, actor))) return c.json({ error: 'Only Publishers can do this.' }, 403);
  const rev = await revision(db, revision_id).catch(() => null);
  if (!rev) return c.json({ error: 'not_found' }, 404);
  // record_review_edit checks both again, with the revision locked.
  if (rev.status !== 'ready_for_review')
    return c.json({ error: 'This book is no longer waiting for review.' }, 409);
  if (rev.work_version !== expected_version)
    return c.json({ error: 'Someone else changed this book. Reload to see their changes.' }, 409);
  const work = await loadWork(c.env, rev.id, rev.work_version);
  if (!work) return c.json({ error: 'This book’s text is not available to edit.' }, 409);

  let next: WorkCopy = work;
  let meta: Record<string, unknown> = body.data.meta;
  let from = work.imagesFrom ?? rev.work_version;
  if (restore) {
    const { data: first, error } = await db
      .from('book_fixes')
      .select('inverse')
      .eq('revision_id', rev.id)
      .eq('op->>op', 'review_edit')
      .is('undone_at', null)
      .order('created_at')
      .limit(1)
      .maybeSingle();
    if (error) return rpcError(c, error);
    const inverse = first?.inverse as
      { restore_version?: number; meta?: Record<string, unknown> } | undefined;
    const old =
      inverse?.restore_version === undefined ? null : await loadWork(c.env, rev.id, inverse.restore_version);
    if (!old) return c.json({ error: 'There is nothing to go back to.' }, 409);
    next = old;
    from = old.imagesFrom ?? inverse!.restore_version!;
    // Details the author left out are emptied again.
    const current = (rev.meta ?? {}) as Record<string, unknown>;
    meta = Object.fromEntries(
      META_NAMES.filter(([k]) => k in current || k in (inverse!.meta ?? {})).map(([k]) => [
        k,
        inverse!.meta?.[k] ?? (k === 'content_notes' ? [] : k === 'genres' ? undefined : ''),
      ]),
    );
  } else if (chapters) {
    try {
      next = await applyReview(work, chapters);
    } catch (e) {
      if (e instanceof FixError) return c.json({ error: e.message }, 409);
      throw e;
    }
  }
  const details = metaChanges((rev.meta ?? {}) as Record<string, unknown>, meta);
  const changes = restore
    ? ['Went back to the author’s version']
    : [...reviewChanges(work, next), ...(details.text ? [details.text] : [])];
  if (!changes.length) return c.json({ error: 'Nothing changed yet.' }, 400);

  const { data: book, error: be } = await db
    .from('books')
    .select('is_classic')
    .eq('id', rev.book_id)
    .single();
  if (be) return rpcError(c, be);
  const copy: WorkCopy = { ...next, imagesFrom: from };
  // Written before the RPC takes the version lock, so the database never points at a missing file, and
  // again after it, in case someone who lost the race wrote theirs in between (as in /fix).
  await saveWork(c.env, rev.id, rev.work_version + 1, copy, {});
  const { data, error } = await db.rpc('record_review_edit', {
    p_rev: rev.id,
    p_expected_version: rev.work_version,
    p_actor: actor,
    p_result: {
      ...countsPayload(copy),
      flags: textFlags(copy, book.is_classic),
      check_keys: TEXT_CHECKS,
    } as unknown as Json,
    p_changes: changes,
    p_meta: details.meta as Json,
    p_restore: restore,
  });
  if (error) return rpcError(c, error);
  const res = data as { work_version: number; generation: number };
  await saveWork(c.env, rev.id, res.work_version, copy, {});
  c.executionCtx.waitUntil(
    runStage(c.env, { revision_id: rev.id, stage: 'seal', generation: res.generation }).catch((e: unknown) =>
      // The queued message tries again in two minutes.
      console.error('[review] seal', e instanceof Error ? e.message : e),
    ),
  );
  return c.json({ work_version: res.work_version, changes });
});

/** Read once from the stored upload, then kept, so books sent before this existed have it too. */
review.post('/file-details', async (c) => {
  const body = z.object({ revision_id: z.guid() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  if (!(await isPublisher(db, c.var.user.sub))) return c.json({ error: 'Only Publishers can do this.' }, 403);
  const rev = await revision(db, body.data.revision_id).catch(() => null);
  if (!rev) return c.json({ error: 'not_found' }, 404);
  if (rev.file_details) return c.json({ details: rev.file_details });
  const file = rev.source_key && rev.source_type !== 'pdf' ? await c.env.BOOKS.get(rev.source_key) : null;
  const details = file ? fileDetails(new Uint8Array(await file.arrayBuffer()), rev.source_type ?? '') : null;
  if (!details) return c.json({ details: null });
  const { error } = await db.rpc('record_file_details', { p_rev: rev.id, p_details: details as Json });
  if (error) return rpcError(c, error);
  return c.json({ details });
});

export default review;
