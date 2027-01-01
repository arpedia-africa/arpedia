// Book endpoints (docs/prd/12-book-pipeline.md Server): signed object PUT and GET, then the author
// path (upload, finalize, confirm chapters, submit, status). Staff fixes, release and previews are in
// staff.ts and the desk CLI's endpoints in desk.ts.
import type { Json } from '@arpedia/core';
import { TEXT_CHECKS, applyEdits } from '@arpedia/convert';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { requireUser } from '../../auth';
import { serviceDb } from '../../db';
import type { AppEnv } from '../../env';
import arrange, { ChapterEdits, textFlags } from './arrange';
import { countsPayload, loadWork, phoneCountsKey, runStage, type WorkCopy } from './pipeline';
import desk from './desk';
import { rpcError, signedUrl, userDb } from './http';
import multipart, { objectSha256 } from './multipart';
import review from './review';
import staff from './staff';
import staffEdit from './staff-edit';
import { verifyUpload } from './tokens';

const MB = 1024 * 1024;
const LIMITS = { docx: 50 * MB, epub: 50 * MB, pdf: 100 * MB, cover: 10 * MB, converted: 50 * MB };

const books = new Hono<AppEnv>();

// The signed token is the credential here (no JWT), so this route comes before requireUser.
books.put('/objects/:token', async (c) => {
  const claim = await verifyUpload(c.env.UPLOAD_SIGNING_KEY, c.req.param('token'));
  if (!claim || claim.use)
    return c.json({ error: 'This upload link has expired. Start the upload again.' }, 403);
  const size = Number(c.req.header('Content-Length') ?? NaN);
  if (!Number.isFinite(size) || size <= 0 || size > claim.max)
    return c.json({ error: 'file_too_large' }, 413);
  const sha256 = c.req.header('X-Content-SHA256')?.toLowerCase();
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return c.json({ error: 'sha256 required' }, 400);
  try {
    // R2 checks the body against the declared hash and refuses a mismatch.
    await c.env.BOOKS.put(claim.k, c.req.raw.body, { sha256 });
  } catch {
    return c.json({ error: 'The file did not arrive whole. Please upload it again.' }, 400);
  }
  return c.json({ ok: true });
});

// A read link serves the files under its prefix: the working copy for previews, a desk source.
books.get('/objects/:token/:path{.+}', async (c) => {
  const claim = await verifyUpload(c.env.UPLOAD_SIGNING_KEY, c.req.param('token'));
  if (claim?.use !== 'get') return c.json({ error: 'This link has expired.' }, 403);
  const path = c.req.param('path');
  if (path.split('/').some((p) => p === '..' || p === '.' || p === ''))
    return c.json({ error: 'not_found' }, 404);
  const obj = await c.env.BOOKS.get(claim.k.endsWith('/') ? claim.k + path : claim.k);
  if (!obj) return c.json({ error: 'not_found' }, 404);
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'Cache-Control': 'private, max-age=300',
    },
  });
});

// Multipart for files over 5 MB (rule 5): the same signed upload link is the credential.
books.route('/objects/:token/multipart', multipart);

books.use('*', requireUser);
books.route('/', staff);
books.route('/desk', desk);
books.route('/staff-edit', staffEdit);
books.route('/arrange', arrange);
books.route('/review', review);

const UploadBody = z.object({
  book_id: z.uuid().optional(),
  meta: z
    .object({
      source_type: z.enum(['docx', 'epub', 'pdf']),
      title: z.string().max(200).optional(),
      subtitle: z.string().max(200).optional(),
      description: z.string().max(5000).optional(),
      genres: z.array(z.string().max(40)).max(5).optional(),
      content_notes: z.array(z.string().max(40)).max(10).optional(),
      age: z.string().max(10).optional(),
      language: z.string().max(10).optional(),
      author_id: z.uuid().optional(),
      /** Books uploaded for Arpedia only: who wrote the classic. */
      original_author: z.string().trim().max(120).optional(),
      rights_confirmed: z.boolean().optional(),
      replace: z.boolean().optional(),
    })
    .strict(),
});

books.post('/upload', async (c) => {
  const body = UploadBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const { data, error } = await userDb(c).rpc('create_revision', {
    p_meta: body.data.meta as Json,
    ...(body.data.book_id ? { p_book: body.data.book_id } : {}),
  });
  if (error) return rpcError(c, error);
  const rev = data as {
    revision_id: string;
    book_id: string;
    source_key: string;
    cover_key: string;
    converted_key: string | null;
  };
  return c.json({
    book_id: rev.book_id,
    revision_id: rev.revision_id,
    ...(await uploadLinks(c, { ...rev, source_type: body.data.meta.source_type })),
  });
});

async function uploadLinks(
  c: Context<AppEnv>,
  rev: {
    source_key: string;
    cover_key: string;
    converted_key: string | null;
    source_type: keyof typeof LIMITS;
  },
) {
  const url = (k: string, max: number) => signedUrl(c, k, { max });
  const source = await url(rev.source_key, LIMITS[rev.source_type]);
  return {
    expires_at: source.expires_at,
    uploads: {
      source: source.url,
      cover: (await url(rev.cover_key, LIMITS.cover)).url,
      ...(rev.converted_key ? { converted: (await url(rev.converted_key, LIMITS.converted)).url } : {}),
    },
  };
}

// Fresh links for a draft still at the upload step (spec check 11-9): a multipart upload that
// resumes after the 15-minute links ran out keeps its parts, its revision and its keys.
books.post('/upload-urls', async (c) => {
  const body = z.object({ revision_id: z.uuid() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  // get_revision_status lets in the book's author and staff only.
  const { error } = await userDb(c).rpc('get_revision_status', { p_rev: body.data.revision_id });
  if (error) return rpcError(c, error);
  const { data: rev, error: re } = await serviceDb(c.env)
    .from('book_revisions')
    .select('id, status, draft_step, source_type, source_key, cover_key, converted_key')
    .eq('id', body.data.revision_id)
    .single();
  if (re || !rev?.source_key || !rev.cover_key || !rev.source_type)
    return c.json({ error: 'not_found' }, 404);
  if (rev.status !== 'draft' || rev.draft_step !== 'upload')
    return c.json({ error: 'This upload is already finished.' }, 409);
  return c.json({
    revision_id: rev.id,
    ...(await uploadLinks(c, {
      source_key: rev.source_key,
      cover_key: rev.cover_key,
      converted_key: rev.converted_key,
      source_type: rev.source_type,
    })),
  });
});

const FinalizeBody = z.object({
  revision_id: z.uuid(),
  converted: z.boolean(),
  /** Why the phone did not convert (falls back to the desk). */
  reason: z.enum(['conversion_failed', 'out_of_memory', 'too_large', 'conversion_skipped']).optional(),
  /** The phone's own word count of the converted book (rule 11), compared at verify (`convert_drift`). */
  words: z.number().int().min(0).max(10_000_000).optional(),
  /** Desk push only: the epubcheck report as flags (rule 21). */
  flags: z
    .array(
      z.object({
        check_key: z.literal('file_check_error'),
        message: z.string().max(500),
        suggestion: z.string().max(500).optional(),
      }),
    )
    .max(200)
    .optional(),
});

books.post('/finalize', async (c) => {
  const body = FinalizeBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  const { data: rev, error } = await db
    .from('book_revisions')
    .select('id, source_key, converted_key, cover_key')
    .eq('id', body.data.revision_id)
    .single();
  if (error || !rev) return c.json({ error: 'not_found' }, 404);

  // The objects must be there; their hashes come from R2, never from the client. A PDF has no
  // converted key until the desk pushes one.
  const convertedKey = rev.converted_key ?? `src/${rev.id}/converted.epub`;
  const [source, converted, cover] = await Promise.all(
    [rev.source_key, body.data.converted ? convertedKey : null, rev.cover_key].map((k) =>
      k ? c.env.BOOKS.head(k) : null,
    ),
  );
  if (!source || (body.data.converted && !converted))
    return c.json({ error: 'Your upload did not finish. Please upload the file again.' }, 409);
  // Multipart objects carry no SHA-256 in R2, so those are hashed here.
  const [sourceSha, convertedSha, coverSha] = await Promise.all(
    [source, converted, cover].map((o) => objectSha256(c.env.BOOKS, o ?? null)),
  );

  const { data, error: fe } = await db.rpc('finalize_revision', {
    p_rev: rev.id,
    p_actor: c.var.user.sub,
    p_files: {
      source_sha256: sourceSha,
      converted_sha256: convertedSha,
      cover_sha256: coverSha,
      file_bytes: source.size,
      converted: body.data.converted,
      reason: body.data.reason ?? null,
      ...(body.data.flags ? { flags: body.data.flags } : {}),
    } as Json,
  });
  if (fe) return rpcError(c, fe);
  const res = data as { status: string; generation: number; duplicate?: boolean };
  // Rule 11: what the phone counted, for the drift check at verify (only a number and who sent it).
  if (body.data.converted && body.data.words !== undefined && !res.duplicate)
    await c.env.BOOKS.put(
      phoneCountsKey(rev.id),
      JSON.stringify({ words: body.data.words, user: c.var.user.sub }),
      { httpMetadata: { contentType: 'application/json' } },
    );
  if (res.status === 'processing' && !res.duplicate)
    c.executionCtx.waitUntil(
      runStage(c.env, { revision_id: rev.id, stage: 'verify', generation: res.generation }),
    );
  return c.json(res);
});

const ConfirmBody = z.object({ revision_id: z.uuid(), edits: ChapterEdits });

books.post('/confirm', async (c) => {
  const body = ConfirmBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const db = serviceDb(c.env);
  const { data: rev } = await db
    .from('book_revisions')
    .select('id, status, draft_step, work_version, books!book_revisions_book_id_fkey(is_classic)')
    .eq('id', body.data.revision_id)
    .single();
  if (!rev) return c.json({ error: 'not_found' }, 404);
  const work = await loadWork(c.env, rev.id, rev.work_version);
  if (!work || rev.status !== 'draft') return c.json({ error: 'Your chapters are not ready yet.' }, 409);
  let next: WorkCopy;
  try {
    next = applyEdits(work, body.data.edits);
  } catch {
    return c.json({ error: 'invalid_request' }, 400);
  }
  // The text checks run again on the edited chapters, so a renamed chapter loses its title flag.
  const flags = textFlags(next, !!rev.books?.is_classic);
  // The author's confirm RPC checks ownership before anything is stored.
  const { data, error } = await db.rpc('confirm_chapters', {
    p_rev: rev.id,
    p_actor: c.var.user.sub,
    p_result: { ...countsPayload(next), flags, check_keys: TEXT_CHECKS } as unknown as Json,
  });
  if (error) return rpcError(c, error);
  await c.env.BOOKS.put(`work/${rev.id}/v${rev.work_version}/book.json`, JSON.stringify(next));
  return c.json({ ...(data as object), chapters: countsPayload(next).chapters });
});

books.post('/submit', async (c) => {
  const body = z
    // `rights_confirmed`: the author ticked "I own the rights to this book" (app builds from 6 on).
    .object({ revision_id: z.uuid(), rights_confirmed: z.boolean().optional() })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const { data, error } = await userDb(c).rpc('submit_revision', { p_rev: body.data.revision_id });
  if (error) return rpcError(c, error);
  if (body.data.rights_confirmed) {
    // The book is sent either way; the review page says when this record is missing.
    const { error: re } = await serviceDb(c.env).rpc('record_rights', {
      p_rev: body.data.revision_id,
      p_actor: c.var.user.sub,
    });
    if (re) console.error('[submit] rights', re.message);
  }
  const res = data as { status: string; generation: number };
  c.executionCtx.waitUntil(
    runStage(c.env, { revision_id: body.data.revision_id, stage: 'seal', generation: res.generation }),
  );
  return c.json(res);
});

books.get('/status/:id', async (c) => {
  const { data, error } = await userDb(c).rpc('get_revision_status', { p_rev: c.req.param('id') });
  if (error) return rpcError(c, error);
  return c.json(data);
});

export default books;
