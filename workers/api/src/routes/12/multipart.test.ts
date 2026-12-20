import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PART_SIZE, objectSha256 } from './multipart';
import { signUpload } from './tokens';

// Spec check 11-9 / 12-6 (flow 12 rule 5): files over 5 MB go up in multipart parts on the signed
// upload link, a dropped part is sent again, and finalize hashes the joined object itself.
const SECRET = 'test-signing-key';
const REV = '0a1b2c3d-0000-4000-a000-0000000000e1';
const KEY = `src/${REV}/source.docx`;
const userRpc = vi.fn();
const single = vi.fn();
vi.mock('./http', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  userDb: () => ({ rpc: userRpc }),
}));
vi.mock('../../db', () => ({
  serviceDb: () => ({ from: () => ({ select: () => ({ eq: () => ({ single }) }) }) }),
}));
vi.mock('@arpedia/core/jwt', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifySupabaseJwt: vi.fn(async (token: string) => {
    if (token !== 'author-token')
      throw new (await orig<{ AuthError: new (m: string) => Error }>()).AuthError('bad');
    return { sub: '0a1b2c3d-0000-4000-a000-000000000002' };
  }),
}));

const { default: books } = await import('./books');

/** Enough of R2's multipart to check the routes: parts kept per upload id, joined on complete. */
function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  let n = 0;
  const obj = (key: string, b: Uint8Array) => ({ key, size: b.length, checksums: {} });
  return {
    objects,
    uploads,
    createMultipartUpload: vi.fn(async (key: string) => {
      const uploadId = `up-${++n}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return { uploadId, key };
    }),
    resumeMultipartUpload: vi.fn((key: string, uploadId: string) => ({
      async uploadPart(part: number, body: ReadableStream) {
        const u = uploads.get(uploadId);
        if (!u || u.key !== key) throw new Error('NoSuchUpload');
        const b = new Uint8Array(await new Response(body).arrayBuffer());
        u.parts.set(part, b);
        return { partNumber: part, etag: `etag-${part}-${b.length}` };
      },
      async complete(parts: { partNumber: number; etag: string }[]) {
        const u = uploads.get(uploadId);
        if (!u || u.key !== key) throw new Error('NoSuchUpload');
        const chunks = parts.map((p) => {
          const b = u.parts.get(p.partNumber);
          if (!b || p.etag !== `etag-${p.partNumber}-${b.length}`) throw new Error('InvalidPart');
          return b;
        });
        const all = new Uint8Array(chunks.reduce((s, b) => s + b.length, 0));
        let at = 0;
        for (const b of chunks) all.set(b, (at += b.length) - b.length);
        uploads.delete(uploadId);
        objects.set(key, all);
        return obj(key, all);
      },
      async abort() {
        uploads.delete(uploadId);
      },
    })),
    get: vi.fn(async (key: string) => {
      const b = objects.get(key);
      return b ? { body: new Response(b).body, arrayBuffer: async () => b.slice().buffer } : null;
    }),
    delete: vi.fn(async (key: string) => void objects.delete(key)),
  };
}

let BOOKS: ReturnType<typeof fakeBucket>;
const env = () => ({ APP_ENV: 'local', SUPABASE_URL: 'http://db', UPLOAD_SIGNING_KEY: SECRET, BOOKS });
const later = () => Math.floor(Date.now() / 1000) + 600;
const token = (claim: Partial<Parameters<typeof signUpload>[1]> = {}) =>
  signUpload(SECRET, { k: KEY, max: 12 * 1024 * 1024, exp: later(), ...claim });
/** A token with its signature's first character changed (all six of its bits are signature bits). */
const forge = (t: string) => {
  const [body, sig] = t.split('.') as [string, string];
  return `${body}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
};
const req = (path: string, init: RequestInit = {}) => books.request(path, init, env());
const part = (t: string, id: string, n: number, bytes: Uint8Array) =>
  req(`/objects/${t}/multipart/${n}?upload_id=${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Length': String(bytes.length) },
    body: bytes,
  });

beforeEach(() => {
  BOOKS = fakeBucket();
  userRpc.mockReset();
  single.mockReset();
});

describe('multipart upload', () => {
  it('starts, takes parts (one sent twice after a drop), completes and keeps the joined file', async () => {
    const t = await token();
    const start = await req(`/objects/${t}/multipart`, { method: 'POST' });
    expect(start.status).toBe(200);
    const { upload_id, part_size, max_parts } = (await start.json()) as {
      upload_id: string;
      part_size: number;
      max_parts: number;
    };
    expect(part_size).toBe(PART_SIZE);
    expect(max_parts).toBe(3);

    const a = new Uint8Array(PART_SIZE).fill(1);
    const b = new Uint8Array(PART_SIZE).fill(2);
    const last = new Uint8Array(10).fill(3);
    const e1 = (await (await part(t, upload_id, 1, a)).json()) as { etag: string };
    await part(t, upload_id, 2, b); // the connection drops before the phone reads the answer
    const e2 = (await (await part(t, upload_id, 2, b)).json()) as { etag: string };
    const e3 = (await (await part(t, upload_id, 3, last)).json()) as { etag: string };

    const done = await req(`/objects/${t}/multipart/complete`, {
      method: 'POST',
      body: JSON.stringify({
        upload_id,
        parts: [
          { part: 3, etag: e3.etag },
          { part: 1, etag: e1.etag },
          { part: 2, etag: e2.etag },
        ],
      }),
    });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ ok: true, size: 2 * PART_SIZE + 10 });
    expect(BOOKS.objects.get(KEY)!.length).toBe(2 * PART_SIZE + 10);
  });

  it('refuses read links, statement links, expired and forged links', async () => {
    for (const t of [
      await token({ use: 'get' }),
      await token({ use: 'statement' }),
      await token({ exp: Math.floor(Date.now() / 1000) - 1 }),
      forge(await token()),
    ])
      expect((await req(`/objects/${t}/multipart`, { method: 'POST' })).status).toBe(403);
    expect(BOOKS.createMultipartUpload).not.toHaveBeenCalled();
  });

  it('refuses a part past the size limit, too big, or with a bad number', async () => {
    const t = await token();
    const { upload_id } = (await (await req(`/objects/${t}/multipart`, { method: 'POST' })).json()) as {
      upload_id: string;
    };
    expect((await part(t, upload_id, 4, new Uint8Array(10))).status).toBe(400);
    expect((await part(t, upload_id, 0, new Uint8Array(10))).status).toBe(400);
    expect((await part(t, upload_id, 1, new Uint8Array(PART_SIZE + 1))).status).toBe(413);
    // Part 3 may only hold what is left under the 12 MB limit.
    expect((await part(t, upload_id, 3, new Uint8Array(3 * 1024 * 1024))).status).toBe(413);
    expect((await part(t, 'nope', 1, new Uint8Array(10))).status).toBe(409);
  });

  it('refuses a complete with a gap, and an unknown upload', async () => {
    const t = await token();
    const { upload_id } = (await (await req(`/objects/${t}/multipart`, { method: 'POST' })).json()) as {
      upload_id: string;
    };
    const gap = await req(`/objects/${t}/multipart/complete`, {
      method: 'POST',
      body: JSON.stringify({ upload_id, parts: [{ part: 2, etag: 'x' }] }),
    });
    expect(gap.status).toBe(400);
    const unknown = await req(`/objects/${t}/multipart/complete`, {
      method: 'POST',
      body: JSON.stringify({ upload_id: 'nope', parts: [{ part: 1, etag: 'x' }] }),
    });
    expect(unknown.status).toBe(409);
  });

  it('aborts', async () => {
    const t = await token();
    const { upload_id } = (await (await req(`/objects/${t}/multipart`, { method: 'POST' })).json()) as {
      upload_id: string;
    };
    expect((await req(`/objects/${t}/multipart?upload_id=${upload_id}`, { method: 'DELETE' })).status).toBe(
      200,
    );
    expect(BOOKS.uploads.size).toBe(0);
  });
});

describe('POST /upload-urls', () => {
  const ask = (body: unknown) =>
    req('/upload-urls', {
      method: 'POST',
      headers: { Authorization: 'Bearer author-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const row = (over: Record<string, unknown> = {}) => ({
    data: {
      id: REV,
      status: 'draft',
      draft_step: 'upload',
      source_type: 'docx',
      source_key: KEY,
      cover_key: `src/${REV}/cover`,
      converted_key: `src/${REV}/converted.epub`,
      ...over,
    },
    error: null,
  });

  it('gives fresh links for a draft at the upload step, to its author or staff', async () => {
    userRpc.mockResolvedValue({ data: { status: 'draft' }, error: null });
    single.mockResolvedValue(row());
    const res = await ask({ revision_id: REV });
    expect(res.status).toBe(200);
    expect(userRpc).toHaveBeenCalledWith('get_revision_status', { p_rev: REV });
    const j = (await res.json()) as { uploads: Record<string, string> };
    expect(Object.keys(j.uploads).sort()).toEqual(['converted', 'cover', 'source']);
  });

  it('refuses someone else and a finished upload', async () => {
    userRpc.mockResolvedValue({ data: null, error: { message: 'not allowed', code: '42501' } });
    expect((await ask({ revision_id: REV })).status).toBe(403);
    userRpc.mockResolvedValue({ data: { status: 'processing' }, error: null });
    single.mockResolvedValue(row({ status: 'processing', draft_step: null }));
    expect((await ask({ revision_id: REV })).status).toBe(409);
    expect((await ask({ revision_id: 'nope' })).status).toBe(400);
  });
});

describe('objectSha256', () => {
  it('uses R2 checksum when there is one, and hashes a multipart object itself', async () => {
    const bucket = fakeBucket();
    const sum = new Uint8Array(32).fill(0xab).buffer;
    expect(await objectSha256(bucket as never, { key: 'a', checksums: { sha256: sum } } as never)).toBe(
      'ab'.repeat(32),
    );
    bucket.objects.set('b', new TextEncoder().encode('abc'));
    expect(await objectSha256(bucket as never, { key: 'b', checksums: {} } as never)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await objectSha256(bucket as never, null)).toBe(null);
  });
});
