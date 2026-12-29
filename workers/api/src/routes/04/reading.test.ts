import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keyLabel, newKey, wrapKey } from '@arpedia/core';

// Flow 04 Server: /download hands out keys and records a licence; with `prefetch` it only signs links.
const USER = '11111111-2222-4333-8444-555555555555';
const REV = '12000000-0000-4000-8000-0000000000a1';
const BOOK = '12000000-0000-4000-9000-0000000000a1';
const DEVICE = '12000000-0000-4000-a000-0000000000d1';
const CH = ['12000000-0000-4000-a000-000000000001', '12000000-0000-4000-a000-000000000002'];
const master = newKey();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

const calls: string[] = [];
let device: { id: string; public_key: string; revoked_at: string | null } | null;
let entitled: { revision_id: string; all: boolean; chapter_uids: string[]; partial_uids: string[] };
let limited: string[] = [];

vi.mock('../../db', () => ({
  serviceDb: () => ({
    from: () => {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: device, error: null }) };
      return q;
    },
    rpc: async (name: string, a: { p_chapter_uids?: string[] }) => {
      calls.push(name);
      if (name === 'get_app_config') return { data: { maintenance: { on: false } }, error: null };
      if (name === 'worker_record_license') return { data: null, error: null };
      const ids = [null, ...(a.p_chapter_uids ?? [])];
      return {
        data: {
          revision_id: REV,
          book_id: BOOK,
          artifact_prefix: 'books/r/g1/',
          keys: await Promise.all(
            ids.map(async (chapter_uid) => ({
              chapter_uid,
              wrapped_key: b64(await wrapKey(master, newKey(), keyLabel(REV, chapter_uid))),
            })),
          ),
          chapters: CH.map((chapter_uid, ord) => ({
            chapter_uid,
            ord,
            free_file: ord === 0 ? 'c0.free.xhtml' : null,
            full_file: `c${ord}.full.xhtml`,
          })),
        },
        error: null,
      };
    },
  }),
}));
vi.mock('../12/http', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  userDb: () => ({ rpc: async () => ({ data: entitled, error: null }) }),
}));
vi.mock('@arpedia/core/jwt', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifySupabaseJwt: vi.fn(async () => ({ sub: USER })),
}));

const { default: reading } = await import('./reading');
const { resetConfigCache } = await import('../16/app-config');

const download = (body: object = {}) =>
  reading.request(
    'https://api.test/download',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ book_id: BOOK, revision_id: REV, device_id: DEVICE, scope: 'owned', ...body }),
    },
    {
      APP_ENV: 'production',
      SUPABASE_URL: 'http://db',
      BOOK_MASTER_KEY: b64(master),
      UPLOAD_SIGNING_KEY: 'test-signing-key',
      KEYS_LIMIT: { limit: async ({ key }: { key: string }) => (limited.push(key), { success: true }) },
      BOOKS: { list: async () => ({ objects: [{ key: 'books/r/g1/img/c0-1.png' }], truncated: false }) },
    },
  );
type Answer = { files: { path: string; url: string }[]; keys?: unknown[]; licence?: unknown; error?: string };
const paths = (a: Answer) => a.files.map((f) => f.path);

beforeEach(async () => {
  calls.length = 0;
  limited = [];
  resetConfigCache();
  entitled = { revision_id: REV, all: false, chapter_uids: [CH[0]!], partial_uids: [] };
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['encrypt', 'decrypt'],
  )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer);
  device = { id: DEVICE, public_key: b64(spki), revoked_at: null };
});

describe('/download', () => {
  it('opening: keys, a recorded licence and links to the files the reader may open', async () => {
    const res = await download({ online: true });
    expect(res.status).toBe(200);
    const a = (await res.json()) as Answer;
    expect(a.keys).toHaveLength(2);
    expect(calls).toContain('worker_record_license');
    expect(paths(a)).toEqual(
      expect.arrayContaining(['manifest.json', 'c0.free.xhtml', 'c0.full.xhtml', 'img/c0-1.png']),
    );
    expect(paths(a)).not.toContain('c1.full.xhtml');
  });

  it('prefetch: links only, no keys, no licence, and its own rate limit', async () => {
    const res = await download({ prefetch: true });
    expect(res.status).toBe(200);
    const a = (await res.json()) as Answer;
    expect(Object.keys(a).sort()).toEqual(['expires_at', 'files']);
    expect(calls).not.toContain('worker_record_license');
    expect(paths(a)).toContain('c0.full.xhtml');
    expect(paths(a)).not.toContain('c1.full.xhtml');
    expect(limited).toEqual([`keys:${USER}:${DEVICE}:ahead`]);
  });

  it('prefetch keeps the same refusals', async () => {
    expect((await download({ prefetch: true, scope: 'whole' })).status).toBe(403);
    device = { ...device!, revoked_at: '2026-12-01T00:00:00Z' };
    expect((await download({ prefetch: true })).status).toBe(403);
    device = null;
    expect((await download({ prefetch: true })).status).toBe(403);
    entitled.revision_id = BOOK;
    expect((await download({ prefetch: true })).status).toBe(409);
  });
});
