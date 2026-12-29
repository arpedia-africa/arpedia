import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv, Env } from '../../env';

const AUTHOR = '0a1b2c3d-0000-4000-a000-000000000001';
const STAFF = '0a1b2c3d-0000-4000-a000-000000000002';
const BOOK = '0a1b2c3d-0000-4000-c000-000000000001';
const BASE = '0a1b2c3d-0000-4000-d000-000000000001';

const db = { roles: [] as { role: string }[], book: {} as Record<string, unknown> | null, open: 0 };
const rpc = vi.fn();
function query(table: string) {
  const q = {
    select: () => q,
    eq: () => q,
    in: () => q,
    maybeSingle: async () => ({ data: db.book, error: null }),
    single: async () => ({ data: { id: BASE, work_version: 4, sealed_work_version: 3 }, error: null }),
    then: (ok: (v: unknown) => void) =>
      ok(table === 'staff_roles' ? { data: db.roles, error: null } : { count: db.open, error: null }),
  };
  return q;
}
vi.mock('../../db', () => ({ serviceDb: () => ({ rpc, from: query }) }));
const { default: arrange } = await import('./arrange');

const block = (n: number, w: string) => ({ html: `<p>${w}</p>`, text: Array(n).fill(w).join(' '), words: n });
const chapter = (title: string, front: string | null = null) => ({
  title,
  titled: true,
  kind: 'chapter',
  parentOrd: null,
  front,
  blocks: [block(600, title.toLowerCase()), block(600, `${title.toLowerCase()}2`)],
});
const live = {
  v: 1,
  chapters: [chapter('Copyright', 'copyright'), chapter('One'), chapter('Two'), chapter('License')],
  anchors: {
    uids: ['u0', 'u1', 'u2', 'u3'],
    ids: [0, 1, 2, 3].map((i) => [`p${i}a`, `p${i}b`]),
    fps: [0, 1, 2, 3].map((i) => [`f${i}a`, `f${i}b`]),
    migrations: [{ old_para_id: 'old', new_para_id: null, nearest_para_id: 'p1a', method: 'nearest' }],
  },
  imagesFrom: 1,
};
const objects = new Map<string, string>();
const env = {
  BOOKS: {
    get: async (key: string) => {
      const b = objects.get(key);
      return b === undefined ? null : { body: b, httpMetadata: {}, json: async () => JSON.parse(b) };
    },
    put: async (key: string, body: string) => void objects.set(key, body),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    }),
  },
} as unknown as Env;

let user = AUTHOR;
const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.set('user', { sub: user } as AppEnv['Variables']['user']);
  await next();
});
app.route('/', arrange);
const post = async (body: Record<string, unknown>) => {
  const res = await app.request(
    '/',
    {
      method: 'POST',
      body: JSON.stringify({ book_id: BOOK, base_revision_id: BASE, edits: [], ...body }),
      headers: { 'Content-Type': 'application/json' },
    },
    env,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};

beforeEach(() => {
  user = AUTHOR;
  db.roles = [];
  db.open = 0;
  db.book = { author_id: AUTHOR, status: 'live', current_revision_id: BASE, is_classic: false };
  objects.clear();
  objects.set(`work/${BASE}/v3/book.json`, JSON.stringify(live));
  objects.set(`work/${BASE}/v1/img/1.png`, 'image');
  rpc.mockReset();
  rpc.mockImplementation(async (_: string, a: { p_rev: string }) => ({
    data: { revision_id: a.p_rev, revision_no: 2 },
    error: null,
  }));
});

const drop = {
  edits: [
    { op: 'remove', ord: 3 },
    { op: 'remove', ord: 0 },
  ],
};

describe('POST /v1/books/arrange', () => {
  it('keeps the changes on a copy; the live book’s files stay as they are', async () => {
    const res = await post(drop);
    expect(res.status).toBe(200);
    const id = res.json.revision_id as string;
    const saved = JSON.parse(objects.get(`work/${id}/v3/book.json`)!) as typeof live;
    expect(saved.anchors.uids).toEqual(['u1', 'u2']);
    expect(saved.anchors.migrations).toEqual([]);
    expect(objects.get(`work/${id}/v1/img/1.png`)).toBe('image');
    expect(JSON.parse(objects.get(`work/${BASE}/v3/book.json`)!)).toEqual(live);
    const [name, args] = rpc.mock.calls[0]!;
    expect(name).toBe('open_arrangement');
    expect(args).toMatchObject({ p_book: BOOK, p_base: BASE, p_actor: AUTHOR, p_meta: {} });
    expect(args.p_result).toMatchObject({ words: 2400, chapters: [{ title: 'One' }, { title: 'Two' }] });
    expect(args.p_result.flags.map((f: { check_key: string }) => f.check_key)).toEqual(['copyright_missing']);
  });

  it('a classic needs no copyright page', async () => {
    db.book = { ...db.book, author_id: 'house', is_classic: true };
    db.roles = [{ role: 'publisher' }];
    user = STAFF;
    const res = await post({ ...drop, meta: { original_author: ' Isabella Alden ' } });
    expect(res.status).toBe(200);
    const args = rpc.mock.calls[0]![1];
    expect(args.p_result.flags).toEqual([]);
    expect(args.p_meta).toEqual({ original_author: 'Isabella Alden' });
  });

  it('refuses other people, stale copies, open updates and empty or impossible changes', async () => {
    user = STAFF;
    expect((await post(drop)).status).toBe(404);
    user = AUTHOR;
    expect((await post({ ...drop, base_revision_id: '0a1b2c3d-0000-4000-d000-000000000009' })).status).toBe(
      409,
    );
    expect((await post({})).status).toBe(400);
    expect((await post({ edits: [{ op: 'move', ord: 0, to: 9 }] })).status).toBe(400);
    expect((await post({ edits: [{ op: 'erase', ord: 0 }] })).status).toBe(400);
    db.open = 1;
    expect((await post(drop)).status).toBe(409);
    db.open = 0;
    db.book = { ...db.book, status: 'unpublished' };
    expect((await post(drop)).status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
    expect([...objects.keys()].every((k) => k.startsWith(`work/${BASE}/`))).toBe(true);
  });
});
