// Flow 12 rule 5 (spec check 11-9 / 12-6): files over 5 MB go up in R2 multipart parts, so a dropped
// connection resumes from the last part instead of starting again. The signed upload link from
// POST /v1/books/upload (or /upload-urls) is the credential, as for the single PUT:
//   POST   /v1/books/objects/:token/multipart                       → {upload_id, part_size, max_parts}
//   PUT    /v1/books/objects/:token/multipart/:part?upload_id=…     one part (1-based) → {part, etag}
//   POST   /v1/books/objects/:token/multipart/complete              {upload_id, parts: [{part, etag}]}
//   DELETE /v1/books/objects/:token/multipart?upload_id=…           give up (abort)
// Every part but the last is exactly `part_size`; the phone keeps the {part, etag} pairs it got back
// (R2 has no "list parts"), so after a drop it sends only the parts it has no etag for. The whole
// object may not exceed the link's size limit (checked per part and again on complete). R2 keeps no
// SHA-256 for a multipart object; finalize hashes it itself (`objectSha256`).
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../env';
import { verifyUpload, type UploadClaim } from './tokens';

/** R2's smallest part (all but the last must be at least this, and the same size). */
export const PART_SIZE = 5 * 1024 * 1024;

const expired = (c: Context<AppEnv>) =>
  c.json({ error: 'This upload link has expired. Start the upload again.' }, 403);

async function uploadClaim(c: Context<AppEnv>): Promise<UploadClaim | null> {
  const claim = await verifyUpload(c.env.UPLOAD_SIGNING_KEY, c.req.param('token') ?? '');
  // An upload link has no `use`; read links and statement links never upload.
  return claim && !claim.use && claim.max > 0 ? claim : null;
}

const maxParts = (claim: UploadClaim) => Math.max(1, Math.ceil(claim.max / PART_SIZE));
const uploadId = z.string().min(1).max(1024);

const multipart = new Hono<AppEnv>();

multipart.post('/', async (c) => {
  const claim = await uploadClaim(c);
  if (!claim) return expired(c);
  const up = await c.env.BOOKS.createMultipartUpload(claim.k);
  return c.json({ upload_id: up.uploadId, part_size: PART_SIZE, max_parts: maxParts(claim) });
});

multipart.post('/complete', async (c) => {
  const claim = await uploadClaim(c);
  if (!claim) return expired(c);
  const body = z
    .object({
      upload_id: uploadId,
      parts: z
        .array(z.object({ part: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(200) }))
        .min(1)
        .max(10_000),
    })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid_request' }, 400);
  const parts = [...body.data.parts].sort((a, b) => a.part - b.part);
  if (parts.some((p, i) => p.part !== i + 1) || parts.length > maxParts(claim))
    return c.json({ error: 'Some parts are missing. Upload them again.' }, 400);
  let obj: R2Object;
  try {
    obj = await c.env.BOOKS.resumeMultipartUpload(claim.k, body.data.upload_id).complete(
      parts.map((p) => ({ partNumber: p.part, etag: p.etag })),
    );
  } catch {
    return c.json({ error: 'The file did not arrive whole. Please upload it again.' }, 409);
  }
  if (obj.size > claim.max) {
    await c.env.BOOKS.delete(claim.k);
    return c.json({ error: 'file_too_large' }, 413);
  }
  return c.json({ ok: true, size: obj.size });
});

multipart.put('/:part', async (c) => {
  const claim = await uploadClaim(c);
  if (!claim) return expired(c);
  const part = Number(c.req.param('part'));
  const id = uploadId.safeParse(c.req.query('upload_id'));
  if (!Number.isInteger(part) || part < 1 || part > maxParts(claim) || !id.success)
    return c.json({ error: 'invalid_request' }, 400);
  const size = Number(c.req.header('Content-Length') ?? NaN);
  if (!Number.isFinite(size) || size <= 0 || size > PART_SIZE || (part - 1) * PART_SIZE + size > claim.max)
    return c.json({ error: 'file_too_large' }, 413);
  if (!c.req.raw.body) return c.json({ error: 'invalid_request' }, 400);
  try {
    const up = c.env.BOOKS.resumeMultipartUpload(claim.k, id.data);
    const done = await up.uploadPart(part, c.req.raw.body);
    return c.json({ part: done.partNumber, etag: done.etag });
  } catch {
    // An unknown or finished upload id, or a broken body: the phone starts this part (or the file) again.
    return c.json({ error: 'The part did not arrive whole. Please upload it again.' }, 409);
  }
});

multipart.delete('/', async (c) => {
  const claim = await uploadClaim(c);
  if (!claim) return expired(c);
  const id = uploadId.safeParse(c.req.query('upload_id'));
  if (!id.success) return c.json({ error: 'invalid_request' }, 400);
  await c.env.BOOKS.resumeMultipartUpload(claim.k, id.data)
    .abort()
    .catch(() => undefined);
  return c.json({ ok: true });
});

export default multipart;

/** SHA-256 of an object as hex: R2's own checksum (single PUT with a hash), else hashed here. */
export async function objectSha256(bucket: R2Bucket, obj: R2Object | null): Promise<string | null> {
  if (!obj) return null;
  const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (obj.checksums.sha256) return hex(obj.checksums.sha256);
  const body = await bucket.get(obj.key);
  if (!body) return null;
  if (typeof DigestStream === 'function') {
    const digest = new DigestStream('SHA-256');
    await body.body.pipeTo(digest);
    return hex(await digest.digest);
  }
  return hex(await crypto.subtle.digest('SHA-256', await body.arrayBuffer()));
}
