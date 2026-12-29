import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv, Env } from '../../env';
import { signUpload } from './tokens';

const STAFF = '0a1b2c3d-0000-4000-a000-000000000002';
const BOOK = '0a1b2c3d-0000-4000-c000-000000000001';
const BASE = '0a1b2c3d-0000-4000-d000-000000000001';
const NEW = '0a1b2c3d-0000-4000-d000-0000000000a1';
const KEY = 'test-signing-key-test-signing-key';

// The database as the Worker's service client sees it.
const db = {
  roles: [{ role: 'publisher' }] as { role: string }[],
  book: { status: 'live', current_revision_id: BASE } as Record<string, unknown> | null,
  open: 0,
  existing: 0,
  covers: [] as { id: string; cover_key: string; book: { current_revision_id: string | null } }[],
  base: { id: BASE, work_version: 4, sealed_work_version: 3 },
};
const rpc = vi.fn();
function query(table: string) {
  let open = false;
  let covers = false;
  const q = {
    select: () => q,
    eq: () => q,
    in: () => ((open = true), q),
    not: () => ((covers = true), q),
    order: () => q,
    maybeSingle: async () => ({ data: db.book, error: null }),
    single: async () => ({ data: db.base, error: null }),
    then: (ok: (v: unknown) => void) =>
      ok(
        table === 'staff_roles'
          ? { data: db.roles, error: null }
          : covers
            ? { data: db.covers, error: null }
            : { count: open ? db.open : db.existing, data: null, error: null },
      ),
  };
  return q;
}
vi.mock('../../db', () => ({ serviceDb: () => ({ rpc, from: query }) }));

const { default: edit, coverFlags } = await import('./staff-edit');

/** A PNG header with the given size (imageSize reads the IHDR chunk). */
function png(width: number, height: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

const objects = new Map<string, Uint8Array>();
const env = {
  UPLOAD_SIGNING_KEY: KEY,
  BOOKS: {
    get: async (key: string) => {
      const b = objects.get(key);
      return b
        ? {
            body: b,
            httpMetadata: {},
            arrayBuffer: async () => b.slice().buffer,
            json: async () => JSON.parse(new TextDecoder().decode(b)),
            checksums: { sha256: new Uint8Array(32).fill(0xab).buffer },
          }
        : null;
    },
    put: async (key: string, body: Uint8Array) => void objects.set(key, body),
    delete: async (key: string) => void objects.delete(key),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    }),
  },
} as unknown as Env;

const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.set('user', { sub: STAFF } as AppEnv['Variables']['user']);
  await next();
});
app.route('/', edit);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
/** The id the checked cover was stored under; the uploaded object itself is gone. */
const savedId = () => {
  const keys = [...objects.keys()].filter((k) => /^src\/.+\/cover$/.test(k));
  expect(keys).toHaveLength(1);
  expect(keys[0]).not.toBe(`src/${NEW}/cover`);
  return keys[0]!.split('/')[1];
};
const get = (path: string) => app.request(path, {}, env, ctx);
const post = async (path: string, body: unknown) => {
  const res = await app.request(
    path,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
    env,
    ctx,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const coverToken = (k = `src/${NEW}/cover`) =>
  signUpload(KEY, { k, max: 10 * 1024 * 1024, exp: Math.floor(Date.now() / 1000) + 600 });

beforeEach(() => {
  rpc.mockReset();
  objects.clear();
  db.roles = [{ role: 'publisher' }];
  db.book = { status: 'live', current_revision_id: BASE };
  db.open = 0;
  db.existing = 0;
  db.covers = [];
});

describe('coverFlags', () => {
  it('passes a sharp 2:3 cover', () => expect(coverFlags(png(1600, 2560))).toEqual([]));
  it('flags a small or oddly shaped cover', () =>
    expect(coverFlags(png(600, 600))!.map((f) => f.check_key)).toEqual(['cover_too_small', 'cover_aspect']));
  it('refuses bytes that are not a JPG or PNG', () =>
    expect(coverFlags(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull());
});

describe('POST /v1/books/staff-edit (details)', () => {
  it('copies the sealed working copy under a new id, then saves the revision', async () => {
    rpc.mockImplementation(async (_fn: string, a: { p_rev: string }) => ({
      data: { revision_id: a.p_rev, revision_no: 2, status: 'ready_for_review' },
      error: null,
    }));
    objects.set(`work/${BASE}/v3/book.json`, new TextEncoder().encode('{"chapters":[],"imagesFrom":1}'));
    objects.set(`work/${BASE}/v1/img/a.png`, png(10, 10));
    objects.set(`work/${BASE}/v4/book.json`, new TextEncoder().encode('{"chapters":[]}'));
    const res = await post('/', { book_id: BOOK, meta: { title: 'New' }, note: 'Typo' });
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('ready_for_review');
    const id = res.json.revision_id as string;
    expect(rpc).toHaveBeenCalledWith('staff_revise_book', {
      p_rev: id,
      p_book: BOOK,
      p_meta: { title: 'New' },
      p_actor: STAFF,
      p_note: 'Typo',
    });
    expect(objects.has(`work/${id}/v3/book.json`)).toBe(true);
    expect(objects.has(`work/${id}/v1/img/a.png`)).toBe(true);
    // Only the sealed version and its images, not a later unsealed one.
    expect(objects.has(`work/${id}/v4/book.json`)).toBe(false);
  });

  it('copies nothing when the database would refuse', async () => {
    objects.set(`work/${BASE}/v3/book.json`, new TextEncoder().encode('{"chapters":[]}'));
    const size = objects.size;
    db.roles = [];
    expect((await post('/', { book_id: BOOK, meta: { title: 'X' } })).status).toBe(403);
    db.roles = [{ role: 'publisher' }];
    db.open = 1;
    expect((await post('/', { book_id: BOOK, meta: { title: 'X' } })).status).toBe(409);
    db.open = 0;
    db.book = { status: 'unpublished', current_revision_id: BASE };
    expect((await post('/', { book_id: BOOK, meta: { title: 'X' } })).status).toBe(409);
    db.book = null;
    expect((await post('/', { book_id: BOOK, meta: { title: 'X' } })).status).toBe(404);
    expect(objects.size).toBe(size);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('passes database refusals through as HTTP statuses', async () => {
    rpc.mockResolvedValue({
      data: null,
      error: { code: '22023', message: 'staff_revise_book: nothing changed' },
    });
    expect((await post('/', { book_id: BOOK, meta: { title: 'Same' } })).status).toBe(400);
  });

  it('refuses unknown fields, an empty genre list and bad ids before the database', async () => {
    expect((await post('/', { book_id: BOOK, meta: { source_key: 'x' } })).status).toBe(400);
    expect((await post('/', { book_id: BOOK, meta: { genres: [] } })).status).toBe(400);
    expect((await post('/', { book_id: 'nope', meta: {} })).status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('Replace cover', () => {
  it('POST /cover gives a signed upload link and token; nothing is saved yet', async () => {
    const res = await post('/cover', { book_id: BOOK });
    expect(res.status).toBe(200);
    expect(res.json.upload).toContain(`/v1/books/objects/${res.json.cover_token as string}`);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('saves with the cover hash and flags, under an id the upload link cannot reach', async () => {
    objects.set(`src/${NEW}/cover`, png(600, 900));
    rpc.mockResolvedValue({
      data: { revision_id: NEW, revision_no: 2, status: 'ready_for_review' },
      error: null,
    });
    const res = await post('/', { book_id: BOOK, cover_token: await coverToken() });
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('staff_revise_book', {
      p_rev: savedId(),
      p_book: BOOK,
      p_meta: {},
      p_actor: STAFF,
      p_cover: {
        sha256: 'ab'.repeat(32),
        flags: [expect.objectContaining({ check_key: 'cover_too_small' })],
      },
    });
  });

  it('refuses a forged or foreign token, and one already saved', async () => {
    objects.set(`src/${NEW}/cover`, png(1600, 2560));
    expect((await post('/', { book_id: BOOK, cover_token: 'forged.token' })).status).toBe(409);
    expect(
      (await post('/', { book_id: BOOK, cover_token: await coverToken(`work/${NEW}/v1/x`) })).status,
    ).toBe(409);
    db.existing = 1;
    expect((await post('/', { book_id: BOOK, cover_token: await coverToken() })).status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('asks again when the cover never arrived', async () => {
    expect((await post('/', { book_id: BOOK, cover_token: await coverToken() })).status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('deletes and refuses a cover that is not an image', async () => {
    objects.set(`src/${NEW}/cover`, new TextEncoder().encode('<html>'));
    expect((await post('/', { book_id: BOOK, cover_token: await coverToken() })).status).toBe(400);
    expect(objects.has(`src/${NEW}/cover`)).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('Cover of a book still in the pipeline', () => {
  const REV = '0a1b2c3d-0000-4000-d000-000000000009';

  it('POST /cover works for an open revision of a book that is not live, for Publishers only', async () => {
    db.book = { status: 'draft', current_revision_id: null };
    expect((await post('/cover', { revision_id: REV })).status).toBe(200);
    db.roles = [];
    expect((await post('/cover', { revision_id: REV })).status).toBe(403);
  });

  it('sets the uploaded cover with its hash, flags and note', async () => {
    objects.set(`src/${NEW}/cover`, png(600, 900));
    rpc.mockResolvedValue({
      data: { revision_id: REV, revision_no: 1, status: 'ready_for_review' },
      error: null,
    });
    const res = await post('/set-cover', {
      revision_id: REV,
      cover_token: await coverToken(),
      note: ' New ',
    });
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('staff_set_cover', {
      p_rev: REV,
      p_upload: savedId(),
      p_cover: {
        sha256: 'ab'.repeat(32),
        flags: [expect.objectContaining({ check_key: 'cover_too_small' })],
      },
      p_actor: STAFF,
      p_note: 'New',
    });
  });

  it('lets the author change the cover of their own draft, not of a book already sent', async () => {
    db.roles = [];
    db.book = { status: 'draft', books: { author_id: STAFF } };
    expect((await post('/cover', { revision_id: REV })).status).toBe(200);
    objects.set(`src/${NEW}/cover`, png(1600, 2400));
    rpc.mockResolvedValue({ data: { revision_id: REV, revision_no: 1, status: 'draft' }, error: null });
    const save = async () => post('/set-cover', { revision_id: REV, cover_token: await coverToken() });
    expect((await save()).status).toBe(200);
    db.book = { status: 'ready_for_review', books: { author_id: STAFF } };
    expect((await save()).status).toBe(403);
    db.book = { status: 'draft', books: { author_id: BOOK } };
    expect((await save()).status).toBe(403);
  });

  it('refuses other staff, forged tokens, missing files and files that are not images', async () => {
    const save = async (cover_token: string) =>
      (await post('/set-cover', { revision_id: REV, cover_token })).status;
    expect(await save('forged.token')).toBe(409);
    expect(await save(await coverToken())).toBe(409);
    objects.set(`src/${NEW}/cover`, new TextEncoder().encode('<html>'));
    expect(await save(await coverToken())).toBe(400);
    expect(objects.has(`src/${NEW}/cover`)).toBe(false);
    db.roles = [];
    expect(await save(await coverToken())).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('GET /cover/:id serves an unreleased cover to staff only', async () => {
    objects.set(`src/${NEW}/cover`, png(600, 900));
    const ok = await get(`/cover/${NEW}?w=240`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Content-Type')).toBe('image/png');
    expect(ok.headers.get('Cache-Control')).toMatch(/^private/);
    expect((await get(`/cover/${NEW}?w=99`)).status).toBe(400);
    expect((await get('/cover/nope')).status).toBe(404);
    expect((await get(`/cover/${REV}`)).status).toBe(404);
    db.roles = [];
    expect((await get(`/cover/${NEW}`)).status).toBe(403);
  });

  it("GET /cover/book/:id serves the book's current cover, else its newest", async () => {
    const at = (id: string, current: string | null) => ({
      id,
      cover_key: `src/${id}/cover`,
      book: { current_revision_id: current },
    });
    objects.set(`src/${NEW}/cover`, png(600, 900));
    objects.set(`src/${BASE}/cover`, png(600, 901));
    db.covers = [at(NEW, BASE), at(BASE, BASE)];
    const live = await get(`/cover/book/${BOOK}?w=120`);
    expect(new Uint8Array(await live.arrayBuffer())).toEqual(png(600, 901));
    expect(live.headers.get('Cache-Control')).toBe('private, max-age=300');
    db.covers = [at(NEW, null)];
    const newest = await get(`/cover/book/${BOOK}`);
    expect(new Uint8Array(await newest.arrayBuffer())).toEqual(png(600, 900));
    db.covers = [];
    expect((await get(`/cover/book/${BOOK}`)).status).toBe(404);
    db.roles = [];
    expect((await get(`/cover/book/${BOOK}`)).status).toBe(403);
  });
});
