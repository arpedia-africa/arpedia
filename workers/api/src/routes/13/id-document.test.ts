import { openFile, sealFile } from '@arpedia/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Spec check 13-14: after Ask for document the author uploads an ID document; it is sealed into
// R2 and recorded by record_id_document (pgTAP 13_id_document_test.sql). Finance and Super admins
// open it through admin_bank_account's role check.
const AUTHOR = '11111111-2222-4333-8444-555555555555';
const ACCOUNT = '22222222-3333-4444-8555-666666666666';
const rpc = vi.fn();
const userRpc = vi.fn();
vi.mock('../../db', () => ({ serviceDb: () => ({ rpc }) }));
vi.mock('../12/http', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  userDb: () => ({ rpc: userRpc }),
}));
vi.mock('@arpedia/core/jwt', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifySupabaseJwt: vi.fn(async (token: string) => {
    if (token !== 'good-token')
      throw new (await orig<{ AuthError: new (m: string) => Error }>()).AuthError('bad');
    return { sub: AUTHOR };
  }),
}));

const { default: earnings, sniffIdDocument, ID_DOCUMENT_MAX } = await import('./earnings');

const KEY_B64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));
const KEY = new Uint8Array(32).fill(3);
const files = new Map<string, Uint8Array>();
const BOOKS = {
  put: vi.fn(async (k: string, v: Uint8Array) => void files.set(k, v)),
  get: vi.fn(async (k: string) => {
    const v = files.get(k);
    return v ? { arrayBuffer: async () => v.slice().buffer } : null;
  }),
  delete: vi.fn(async (k: string) => void files.delete(k)),
};
const env = { APP_ENV: 'production', SUPABASE_URL: 'http://db', PAYOUT_ACCOUNT_KEY: KEY_B64, BOOKS };

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
const PDF = new TextEncoder().encode('%PDF-1.7 id');

const upload = (
  body: Uint8Array,
  type = 'image/jpeg',
  e: Record<string, unknown> = env,
  token = 'good-token',
) =>
  earnings.request(
    '/id-document',
    { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': type }, body },
    e,
  );
const open = (id = ACCOUNT) =>
  earnings.request(`/bank-accounts/${id}/document`, { headers: { Authorization: 'Bearer good-token' } }, env);

beforeEach(() => {
  rpc.mockReset();
  userRpc.mockReset();
  files.clear();
  BOOKS.put.mockClear();
  BOOKS.delete.mockClear();
});

describe('sniffIdDocument', () => {
  it('reads JPEG, PNG and PDF from their first bytes, nothing else', () => {
    expect(sniffIdDocument(JPEG)).toBe('image/jpeg');
    expect(sniffIdDocument(PNG)).toBe('image/png');
    expect(sniffIdDocument(PDF)).toBe('application/pdf');
    expect(sniffIdDocument(new TextEncoder().encode('<svg onload=x>'))).toBe(null);
    expect(sniffIdDocument(new Uint8Array())).toBe(null);
  });
});

describe('PUT /id-document', () => {
  it('needs a signed-in author', async () => {
    expect((await upload(JPEG, 'image/jpeg', env, 'nope')).status).toBe(401);
  });

  it('answers 503 without the payout account key outside the local stack', async () => {
    expect((await upload(JPEG, 'image/jpeg', { ...env, PAYOUT_ACCOUNT_KEY: undefined })).status).toBe(503);
  });

  it('refuses other types, and bytes that are not what they claim', async () => {
    expect((await upload(JPEG, 'image/gif')).status).toBe(415);
    expect((await upload(PDF, 'image/jpeg')).status).toBe(415);
    expect((await upload(new Uint8Array(), 'image/png')).status).toBe(400);
    expect(BOOKS.put).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a file over 10 MB', async () => {
    const big = new Uint8Array(ID_DOCUMENT_MAX + 1);
    big.set(JPEG);
    expect((await upload(big)).status).toBe(413);
    expect(BOOKS.put).not.toHaveBeenCalled();
  });

  it('seals the file under the author, records it and removes the one it replaces', async () => {
    rpc.mockResolvedValue({
      data: {
        id: ACCOUNT,
        previous_key: `id-documents/${AUTHOR}/old.png`,
        uploaded_at: '2026-11-29T10:00:00Z',
      },
      error: null,
    });
    files.set(`id-documents/${AUTHOR}/old.png`, new Uint8Array([1]));
    const res = await upload(PNG, 'image/png');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ uploaded_at: '2026-11-29T10:00:00Z' });
    const [fn, args] = rpc.mock.calls[0]!;
    expect(fn).toBe('record_id_document');
    expect(args.p_author).toBe(AUTHOR);
    expect(args.p_key).toMatch(new RegExp(`^id-documents/${AUTHOR}/[0-9a-f-]{36}\\.png$`));
    const stored = files.get(args.p_key)!;
    expect(stored).not.toEqual(PNG);
    expect(await openFile(KEY, stored, `id-document:${AUTHOR}`)).toEqual(PNG);
    expect(files.has(`id-documents/${AUTHOR}/old.png`)).toBe(false);
  });

  it('answers 409 and keeps nothing when nobody asked for a document', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'no_document_requested', code: 'P0001' } });
    const res = await upload(PDF, 'application/pdf');
    expect(res.status).toBe(409);
    expect(files.size).toBe(0);
  });
});

describe('GET /bank-accounts/:id/document', () => {
  it('answers 404 when the caller may not see the account', async () => {
    userRpc.mockResolvedValue({ data: null, error: { message: 'not_found', code: 'P0001' } });
    expect((await open()).status).toBe(404);
    userRpc.mockResolvedValue({
      data: null,
      error: { message: 'Not allowed: release_payouts', code: '42501' },
    });
    expect((await open()).status).toBe(403);
    expect((await open('nope')).status).toBe(404);
  });

  it('answers 404 when no document was uploaded or the key is not under the author', async () => {
    userRpc.mockResolvedValue({ data: { author_id: AUTHOR, id_document_key: null }, error: null });
    expect((await open()).status).toBe(404);
    userRpc.mockResolvedValue({
      data: { author_id: AUTHOR, id_document_key: 'statements/x.pdf' },
      error: null,
    });
    expect((await open()).status).toBe(404);
    expect(BOOKS.get).not.toHaveBeenCalledWith('statements/x.pdf');
  });

  it('opens the sealed file with its type', async () => {
    const k = `id-documents/${AUTHOR}/33333333-3333-4333-8333-333333333333.pdf`;
    files.set(k, await sealFile(KEY, PDF, `id-document:${AUTHOR}`));
    userRpc.mockResolvedValue({ data: { author_id: AUTHOR, id_document_key: k }, error: null });
    const res = await open();
    expect(userRpc).toHaveBeenCalledWith('admin_bank_account', { p_account: ACCOUNT });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
  });
});
