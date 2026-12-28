// Staff Edit details and Replace cover (spec check 03-16; flow 03 admin rule 1, flow 12 rule 41).
// The new revision reuses the live revision's sealed files. This Worker picks its id, copies the
// working copy under it (for the review preview and staff fixes) and checks a new cover, then
// `staff_revise_book` creates the revision and routes it to review in one transaction, so an
// abandoned edit leaves no row behind. Readers keep the live revision until another Publisher
// publishes it.
// A book still in the pipeline takes a new cover on its open revision (`staff_set_cover`): review comes
// after, so nothing reaches readers there either. The author does the same to a draft of their own, when
// they go back a step in Studio.
//   POST /v1/books/staff-edit/cover {book_id | revision_id}      → {cover_token, upload} (PUT the cover there)
//   POST /v1/books/staff-edit {book_id, meta, note, cover_token?} → {revision_id, revision_no, status}
//   POST /v1/books/staff-edit/set-cover {revision_id, cover_token, note} → {revision_id, revision_no, status}
//   GET  /v1/books/staff-edit/cover/{id}?w=                      → the image, released or not (staff only)
import type { Json } from '@arpedia/core';
import { imageSize, imageType } from '@arpedia/convert';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { serviceDb } from '../../db';
import type { AppEnv, Env } from '../../env';
import { rpcError, signedUrl } from './http';
import { coverId, coverWidth, serveCover, writeCoverSizes } from './images';
import { loadWork, workPrefix } from './pipeline';
import { isPublisher } from './staff';
import { verifyUpload } from './tokens';

const COVER_MAX = 10 * 1024 * 1024;
/** R2 calls in flight at once while copying (Workers cap simultaneous connections per request). */
const COPY_BATCH = 6;
const OPEN = ['draft', 'processing', 'with_desk', 'needs_fixes', 'ready_for_review', 'scheduled'] as const;

const edit = new Hono<AppEnv>();
type Db = ReturnType<typeof serviceDb>;

const Meta = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    subtitle: z.string().max(200).optional(),
    description: z.string().max(5000).optional(),
    genres: z.array(z.string().max(40)).min(1).max(5).optional(),
    content_notes: z.array(z.string().max(40)).max(10).optional(),
    age: z.string().max(10).optional(),
    language: z.string().max(10).optional(),
    /** Classics only; the RPC drops it for other books. */
    original_author: z.string().trim().max(120).optional(),
  })
  .strict();

const SaveBody = z.object({
  book_id: z.guid(),
  meta: Meta.default({}),
  note: z.string().trim().max(500).optional(),
  /** From POST /cover: the signed upload token; the cover is at its key, src/{id}/cover. */
  cover_token: z.string().max(1000).optional(),
});

type Flag = { check_key: string; message: string };

/** The cover checks of rule 24 (size and shape), from the image's own bytes; null if not a JPG or PNG. */
export function coverFlags(bytes: Uint8Array): Flag[] | null {
  const kind = imageType(bytes);
  if (kind !== 'jpeg' && kind !== 'png') return null;
  const size = imageSize(bytes);
  const flags: Flag[] = [];
  if (size && size.width < 800)
    flags.push({
      check_key: 'cover_too_small',
      message: `The cover is ${size.width} px wide; 800 px or more looks sharp.`,
    });
  if (size && size.height > 0 && (size.width / size.height < 0.55 || size.width / size.height > 0.7))
    flags.push({
      check_key: 'cover_aspect',
      message: 'The cover is not the usual book shape (about 2 : 3).',
    });
  return flags;
}

/** Copy every object under one prefix to another, a few at a time (no server-side copy in a binding). */
async function copyPrefix(env: Env, from: string, to: string) {
  let cursor: string | undefined;
  do {
    const page = await env.BOOKS.list({ prefix: from, cursor });
    for (let i = 0; i < page.objects.length; i += COPY_BATCH)
      await Promise.all(
        page.objects.slice(i, i + COPY_BATCH).map(async (o) => {
          const obj = await env.BOOKS.get(o.key);
          if (obj)
            await env.BOOKS.put(to + o.key.slice(from.length), obj.body, { httpMetadata: obj.httpMetadata });
        }),
      );
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/**
 * The live revision's working copy, under the new revision's id, so Quick review and staff fixes
 * work on it as on any revision. A book without one (imported before the pipeline) still goes to
 * review; its preview then says it is not ready.
 */
export async function copyWork(env: Env, base: string, rev: string, version: number) {
  const work = await loadWork(env, base, version);
  if (!work) {
    console.warn('[staff-edit] no working copy for', base, version);
    return false;
  }
  await copyPrefix(env, workPrefix(base, version), workPrefix(rev, version));
  const images = work.imagesFrom;
  if (images !== undefined && images !== version)
    await copyPrefix(env, workPrefix(base, images), workPrefix(rev, images));
  return true;
}

const hex = (o: R2Object) =>
  o.checksums.sha256
    ? [...new Uint8Array(o.checksums.sha256)].map((b) => b.toString(16).padStart(2, '0')).join('')
    : null;

/**
 * The live revision to copy, or why the database would refuse (it checks again), so a refused edit
 * copies nothing.
 */
async function liveBase(c: Context<AppEnv>, db: Db, bookId: string) {
  if (!(await isPublisher(db, c.var.user.sub)))
    return { error: c.json({ error: 'Only Publishers can do this.' }, 403) };
  const { data: book, error } = await db
    .from('books')
    .select('status, current_revision_id')
    .eq('id', bookId)
    .maybeSingle();
  if (error) return { error: rpcError(c, error) };
  if (!book) return { error: c.json({ error: 'book not found' }, 404) };
  if (book.status !== 'live' || !book.current_revision_id)
    return { error: c.json({ error: 'only a live book can be edited here' }, 409) };
  const { count } = await db
    .from('book_revisions')
    .select('id', { count: 'exact', head: true })
    .eq('book_id', bookId)
    .in('status', [...OPEN]);
  if (count) return { error: c.json({ error: 'another revision of this book is open' }, 409) };
  const { data: base, error: be } = await db
    .from('book_revisions')
    .select('id, work_version, sealed_work_version')
    .eq('id', book.current_revision_id)
    .single();
  if (be || !base) return { error: c.json({ error: 'book not found' }, 404) };
  return { base };
}

/**
 * The upload id in a cover token, so no client-chosen id ever names R2 keys. One that is already a
 * revision (a repeat) is refused.
 */
async function uploadId(c: Context<AppEnv>, db: Db, token: string) {
  const claim = await verifyUpload(c.env.UPLOAD_SIGNING_KEY, token);
  const id = claim && !claim.use ? coverId(claim.k) : null;
  if (!id) return { error: c.json({ error: 'The cover upload expired. Choose the cover again.' }, 409) };
  const { count } = await db.from('book_revisions').select('id', { count: 'exact', head: true }).eq('id', id);
  if (count) return { error: c.json({ error: 'This cover was already saved.' }, 409) };
  return { id };
}

/**
 * The uploaded cover's hash and flags, stored under a new id. The upload link stays valid for some
 * minutes, so the file it can overwrite is never the one saved and reviewed. Anything that is not a
 * JPG or PNG is deleted.
 */
async function uploadedCover(c: Context<AppEnv>, id: string) {
  const key = `src/${id}/cover`;
  const obj = await c.env.BOOKS.get(key);
  if (!obj) return { error: c.json({ error: 'The new cover did not arrive. Choose it again.' }, 409) };
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const flags = bytes.byteLength <= COVER_MAX ? coverFlags(bytes) : null;
  const sha256 = hex(obj);
  if (!flags || !sha256) {
    await c.env.BOOKS.delete(key);
    return { error: c.json({ error: 'Choose a JPG or PNG cover, up to 10 MB.' }, 400) };
  }
  const saved = crypto.randomUUID();
  await c.env.BOOKS.put(`src/${saved}/cover`, bytes, { httpMetadata: obj.httpMetadata, sha256 });
  await c.env.BOOKS.delete(key);
  return { id: saved, cover: { sha256, flags } };
}

/**
 * Both kinds of revision are already sealed, so the seal won't make the sizes. Until they exist (or
 * if they can't be made) the cover is served as uploaded.
 */
const makeSizes = (c: Context<AppEnv>, id: string) =>
  c.executionCtx.waitUntil(
    writeCoverSizes(c.env, `src/${id}/cover`).catch((e: unknown) =>
      console.error('[staff-edit] cover sizes', e instanceof Error ? e.message : e),
    ),
  );

/** A Publisher, or the author of a draft (the RPC checks both again). */
async function maySetCover(db: Db, user: string, revisionId: string) {
  if (await isPublisher(db, user)) return true;
  const { data } = await db
    .from('book_revisions')
    .select('status, books!book_revisions_book_id_fkey(author_id)')
    .eq('id', revisionId)
    .maybeSingle();
  return data?.status === 'draft' && data.books?.author_id === user;
}

edit.post('/cover', async (c) => {
  const body = z
    .union([z.object({ book_id: z.guid() }), z.object({ revision_id: z.guid() })])
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  if ('book_id' in body.data) {
    const r = await liveBase(c, db, body.data.book_id);
    if (r.error) return r.error;
  } else if (!(await maySetCover(db, c.var.user.sub, body.data.revision_id)))
    return c.json({ error: 'Only Publishers can do this.' }, 403);
  const upload = await signedUrl(c, `src/${crypto.randomUUID()}/cover`, { max: COVER_MAX });
  return c.json({
    cover_token: upload.url.split('/').pop()!,
    upload: upload.url,
    expires_at: upload.expires_at,
  });
});

edit.post('/', async (c) => {
  const body = SaveBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  const r = await liveBase(c, db, body.data.book_id);
  if (r.error) return r.error;
  // With a new cover, the revision takes the id its cover was stored under.
  let id: string = crypto.randomUUID();
  let cover: { sha256: string; flags: Flag[] } | null = null;
  if (body.data.cover_token) {
    const u = await uploadId(c, db, body.data.cover_token);
    if (u.error) return u.error;
    const up = await uploadedCover(c, u.id);
    if (up.error) return up.error;
    ({ id, cover } = up);
  }

  await copyWork(c.env, r.base.id, id, r.base.sealed_work_version ?? r.base.work_version);
  const { data, error } = await db.rpc('staff_revise_book', {
    p_rev: id,
    p_book: body.data.book_id,
    p_meta: body.data.meta as Json,
    p_actor: c.var.user.sub,
    ...(cover ? { p_cover: cover as unknown as Json } : {}),
    ...(body.data.note ? { p_note: body.data.note } : {}),
  });
  if (error) return rpcError(c, error);
  if (cover) makeSizes(c, id);
  return c.json(data as { revision_id: string; revision_no: number; status: string });
});

const SetCoverBody = z.object({
  revision_id: z.guid(),
  cover_token: z.string().max(1000),
  note: z.string().trim().max(500).optional(),
});

edit.post('/set-cover', async (c) => {
  const body = SetCoverBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  if (!(await maySetCover(db, c.var.user.sub, body.data.revision_id)))
    return c.json({ error: 'Only Publishers can do this.' }, 403);
  const u = await uploadId(c, db, body.data.cover_token);
  if (u.error) return u.error;
  const up = await uploadedCover(c, u.id);
  if (up.error) return up.error;
  const { data, error } = await db.rpc('staff_set_cover', {
    p_rev: body.data.revision_id,
    p_upload: up.id,
    p_cover: up.cover as unknown as Json,
    p_actor: c.var.user.sub,
    ...(body.data.note ? { p_note: body.data.note } : {}),
  });
  if (error) return rpcError(c, error);
  makeSizes(c, up.id);
  return c.json(data as { revision_id: string; revision_no: number; status: string });
});

/**
 * Any cover, released or not, for the console (the public route only serves released ones): by the
 * cover's own id, or `/cover/book/{id}` for a book's current cover, else its newest.
 */
async function staffCover(c: Context<AppEnv>, id: string, byBook: boolean) {
  let key: string | null = `src/${id.toLowerCase()}/cover`;
  const width = coverWidth(c.req.query('w'));
  if (!coverId(key)) return c.notFound();
  if (width === undefined) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  const { data, error } = await db
    .from('staff_roles')
    .select('role')
    .eq('user_id', c.var.user.sub)
    .eq('active', true);
  if (error) return rpcError(c, error);
  if (!data.length) return c.json({ error: 'Staff only.' }, 403);
  if (byBook) {
    const { data: revs, error: re } = await db
      .from('book_revisions')
      .select('id, cover_key, book:books!book_revisions_book_id_fkey!inner(current_revision_id)')
      .eq('book_id', id)
      .not('cover_sha256', 'is', null)
      .order('revision_no', { ascending: false });
    if (re) return rpcError(c, re);
    key = (revs.find((r) => r.id === r.book.current_revision_id) ?? revs[0])?.cover_key ?? null;
    if (!key) return c.notFound();
  }
  // A cover's own id never changes image; a book's cover can.
  const cache = `private, max-age=${byBook ? 300 : 86400}`;
  return (await serveCover(c.env, key, width, cache)) ?? c.notFound();
}

edit.get('/cover/book/:id', (c) => staffCover(c, c.req.param('id'), true));
edit.get('/cover/:id', (c) => staffCover(c, c.req.param('id'), false));

export default edit;
