import { strToU8, zipSync } from 'fflate';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv, Env } from '../../env';

const STAFF = '0a1b2c3d-0000-4000-a000-000000000002';
const REV = '0a1b2c3d-0000-4000-a000-0000000000d1';
const [U1, U2] = ['0a1b2c3d-0000-4000-a000-0000000000f1', '0a1b2c3d-0000-4000-a000-0000000000f2'];

const db = {
  roles: [{ role: 'publisher' }],
  rev: {} as Record<string, unknown>,
  book: {},
  first: null as unknown,
};
const rpc = vi.fn();
function query(table: string) {
  const q = {
    select: () => q,
    eq: () => q,
    in: () => q,
    is: () => q,
    order: () => q,
    limit: () => q,
    maybeSingle: async () => ({ data: db.first, error: null }),
    single: async () => ({ data: table === 'books' ? db.book : db.rev, error: null }),
    then: (ok: (v: unknown) => void) => ok({ data: db.roles, error: null }),
  };
  return q;
}
vi.mock('../../db', () => ({ serviceDb: () => ({ rpc, from: query }) }));
const { default: review, metaChanges } = await import('./review');

const block = (t: string) => ({ html: `<p>${t}</p>`, text: t, words: t.split(' ').length });
const work = {
  v: 1,
  chapters: ['One', 'Two'].map((title) => ({
    title,
    titled: true,
    kind: 'chapter',
    parentOrd: null,
    front: null,
    blocks: [block(`${title} first`), block(`${title} second`)],
  })),
  anchors: {
    uids: [U1, U2],
    ids: [
      ['a0', 'a1'],
      ['b0', 'b1'],
    ],
    fps: [
      ['1', '2'],
      ['3', '4'],
    ],
    migrations: [],
  },
  preview: { chapter: 0, paragraph: 0, percent: 10, freeThrough: -1 },
  imagesFrom: 0,
};
const objects = new Map<string, string | Uint8Array>();
const env = {
  BOOKS: {
    get: async (key: string) => {
      const b = objects.get(key);
      return b === undefined
        ? null
        : {
            json: async () => JSON.parse(b as string),
            arrayBuffer: async () => (b as Uint8Array).slice().buffer,
          };
    },
    put: async (key: string, body: string) => void objects.set(key, body),
  },
} as unknown as Env;

const later: Promise<unknown>[] = [];
const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.set('user', { sub: STAFF } as AppEnv['Variables']['user']);
  await next();
});
app.route('/', review);
const post = async (path: string, body: Record<string, unknown>) => {
  const res = await app.request(
    path,
    {
      method: 'POST',
      body: JSON.stringify({ revision_id: REV, ...body }),
      headers: { 'Content-Type': 'application/json' },
    },
    env,
    {
      waitUntil: (p: Promise<unknown>) => void later.push(p),
      passThroughOnException: () => {},
      props: {},
    } as never,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const kept = (uid: string, title: string, ids: string[]) => ({
  uid,
  title,
  blocks: ids.map((id) => ({ id })),
});
const saved = () => JSON.parse(objects.get(`work/${REV}/v4/book.json`) as string);

beforeEach(() => {
  objects.clear();
  objects.set(`work/${REV}/v3/book.json`, JSON.stringify(work));
  db.roles = [{ role: 'publisher' }];
  db.first = null;
  db.book = { title: 'Garden', subtitle: 'A novel', genres: ['Fiction'], is_classic: false };
  db.rev = {
    id: REV,
    book_id: 'b',
    status: 'ready_for_review',
    work_version: 3,
    generation: 1,
    meta: { title: 'Garden', age: '16+' },
    source_type: 'docx',
    source_key: `src/${REV}/source.docx`,
    file_details: null,
  };
  rpc.mockReset();
  rpc.mockResolvedValue({ data: { work_version: 4, generation: 2 }, error: null });
  later.length = 0;
});

describe('POST /review/save', () => {
  it('writes the next copy, then records what changed in words the Worker worked out', async () => {
    const r = await post('/save', {
      expected_version: 3,
      chapters: [
        kept(U2, 'Two', ['b0', 'b1']),
        {
          uid: U1,
          title: 'The rain',
          blocks: [{ id: 'a0', html: '<p onclick="x()">One <b>bold</b></p>' }, { id: 'a1' }],
        },
      ],
      meta: { title: 'Garden', age: '13+' },
    });
    expect(r).toEqual({
      status: 200,
      json: {
        work_version: 4,
        changes: [
          'Renamed “One” to “The rain”',
          'Moved “The rain”',
          'Edited the text of “The rain”',
          'Changed the age rating',
        ],
      },
    });
    expect(rpc.mock.calls[0]).toEqual([
      'record_review_edit',
      expect.objectContaining({
        p_rev: REV,
        p_expected_version: 3,
        p_actor: STAFF,
        p_meta: { age: '13+' },
        p_restore: false,
        p_result: expect.objectContaining({ chapters: expect.any(Array), check_keys: expect.any(Array) }),
      }),
    ]);
    expect(saved().chapters[1].blocks[0].html).toBe('<p>One <b>bold</b></p>');
    expect(saved().anchors.ids).toEqual([
      ['b0', 'b1'],
      ['a0', 'a1'],
    ]);
    // Pictures stay in the version that holds them, and packing starts at once.
    expect(saved().imagesFrom).toBe(0);
    expect(later).toHaveLength(1);
  });

  it('saves nothing when nothing changed, someone else saved first, or the book moved on', async () => {
    const chapters = [kept(U1, 'One', ['a0', 'a1']), kept(U2, 'Two', ['b0', 'b1'])];
    expect((await post('/save', { expected_version: 3, chapters, meta: { title: 'Garden' } })).status).toBe(
      400,
    );
    expect((await post('/save', { expected_version: 2, chapters })).status).toBe(409);
    db.rev.status = 'live';
    expect((await post('/save', { expected_version: 3, chapters })).status).toBe(409);
    db.rev.status = 'ready_for_review';
    expect((await post('/save', { expected_version: 3, chapters: [] })).json.error).toMatch(
      /at least one chapter/,
    );
    db.roles = [];
    expect((await post('/save', { expected_version: 3, chapters })).status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
    expect(objects.has(`work/${REV}/v4/book.json`)).toBe(false);
  });

  it('goes back to the author’s text and details', async () => {
    // As the page showed them before the first change, wherever they were kept.
    const details = { title: 'Garden Draft', subtitle: 'A novel', description: '', genres: [], age: '' };
    db.first = { inverse: { restore_version: 1, meta: {}, details } };
    objects.set(
      `work/${REV}/v1/book.json`,
      JSON.stringify({
        ...work,
        chapters: [work.chapters[0]],
        imagesFrom: undefined,
        anchors: { ...work.anchors, uids: [U1], ids: [['a0', 'a1']], fps: [['1', '2']] },
      }),
    );
    const r = await post('/save', { expected_version: 3, restore: true });
    expect(r.json.changes).toEqual(['Went back to the author’s version']);
    expect(rpc.mock.calls[0]![1]).toMatchObject({
      p_restore: true,
      p_meta: { title: 'Garden Draft', genres: [], age: '' },
    });
    expect(saved()).toMatchObject({ imagesFrom: 1, chapters: [{ title: 'One' }] });
    db.first = null;
    expect((await post('/save', { expected_version: 3, restore: true })).status).toBe(409);
  });

  it('clears a detail that came from the book itself', async () => {
    const r = await post('/save', { expected_version: 3, meta: { subtitle: '' } });
    expect(r.json.changes).toEqual(['Changed the subtitle']);
    expect(rpc.mock.calls[0]![1]).toMatchObject({ p_meta: { subtitle: '' } });
  });

  it('passes a lost race through as a conflict and packs nothing', async () => {
    rpc.mockResolvedValue({
      data: null,
      error: { code: '40001', message: 'Someone else changed this book.' },
    });
    const r = await post('/save', { expected_version: 3, meta: { title: 'New' } });
    expect(r).toEqual({ status: 409, json: { error: 'Someone else changed this book.' } });
    expect(later).toHaveLength(0);
  });
});

describe('metaChanges', () => {
  it('keeps only what differs', () => {
    expect(
      metaChanges({ title: 'A', genres: ['x'] }, { title: 'A', subtitle: '', genres: ['x', 'y'] }),
    ).toEqual({
      meta: { genres: ['x', 'y'] },
      text: 'Changed the genres',
    });
    expect(metaChanges({ title: 'A' }, { title: 'A' }).text).toBeNull();
  });
});

describe('POST /review/file-details', () => {
  it('reads the names in the upload once and keeps them', async () => {
    objects.set(
      `src/${REV}/source.docx`,
      zipSync({ 'docProps/core.xml': strToU8('<c><dc:creator>Folasade Bright</dc:creator></c>') }),
    );
    expect((await post('/file-details', {})).json).toEqual({ details: { author: 'Folasade Bright' } });
    expect(rpc).toHaveBeenCalledWith('record_file_details', {
      p_rev: REV,
      p_details: { author: 'Folasade Bright' },
    });
    rpc.mockClear();
    db.rev.file_details = { author: 'Kept' };
    expect((await post('/file-details', {})).json).toEqual({ details: { author: 'Kept' } });
    db.rev.file_details = null;
    objects.set(`src/${REV}/source.docx`, new Uint8Array([1, 2, 3]));
    expect((await post('/file-details', {})).json).toEqual({ details: { unreadable: true } });
    expect(rpc).toHaveBeenCalledTimes(1);
    rpc.mockClear();
    db.rev = { ...db.rev, file_details: null, source_type: 'pdf' };
    expect((await post('/file-details', {})).json).toEqual({ details: null });
    expect(rpc).not.toHaveBeenCalled();
  });
});
