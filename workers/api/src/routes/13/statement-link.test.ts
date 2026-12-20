import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signUpload } from '../12/tokens';

// Spec check 13-9: the app opens a paid statement through a 5-minute link that needs no sign-in.
// statement_download_key decides who may read which statement (pgTAP 13_statements_test.sql).
const USER = '11111111-2222-4333-8444-555555555555';
const STATEMENT = '22222222-3333-4444-8555-666666666666';
const KEY = `statements/${USER}/cycle-1.pdf`;
const rpc = vi.fn();
vi.mock('../12/http', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  userDb: () => ({ rpc }),
}));
vi.mock('@arpedia/core/jwt', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifySupabaseJwt: vi.fn(async (token: string) => {
    if (token !== 'author-token')
      throw new (await orig<{ AuthError: new (m: string) => Error }>()).AuthError('bad');
    return { sub: USER };
  }),
}));

const { default: statements, LINK_MINUTES } = await import('./statements');

const SECRET = 'test-signing-key';
const files = new Map<string, string>([[KEY, '%PDF-1.4 statement']]);
const BOOKS = {
  head: vi.fn(async (k: string) => (files.has(k) ? { key: k } : null)),
  get: vi.fn(async (k: string) => (files.has(k) ? { body: new Response(files.get(k)).body } : null)),
};
const env = { APP_ENV: 'production', SUPABASE_URL: 'http://db', UPLOAD_SIGNING_KEY: SECRET, BOOKS };

const link = (id = STATEMENT, token = 'author-token') =>
  statements.request(
    `https://api.test/${id}/link`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
    env,
  );
const open = (url: string) => statements.request(url.replace('/v1/earnings/statements', ''), {}, env);

beforeEach(() => {
  rpc.mockReset();
  BOOKS.get.mockClear();
});

describe('POST /:id/link', () => {
  it('needs a signed-in user', async () => {
    expect((await link(STATEMENT, 'nope')).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('answers 404 for a statement the caller may not read, without signing anything', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'not_found', code: 'P0002' } });
    expect((await link()).status).toBe(404);
    rpc.mockResolvedValue({ data: null, error: null });
    expect((await link()).status).toBe(404);
    expect((await link('not-a-uuid')).status).toBe(404);
  });

  it('answers 404 when the PDF is not in R2 yet', async () => {
    rpc.mockResolvedValue({ data: `statements/${USER}/missing.pdf`, error: null });
    expect((await link()).status).toBe(404);
  });

  it('gives a 5-minute link that serves the PDF without a token', async () => {
    rpc.mockResolvedValue({ data: KEY, error: null });
    const res = await link();
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('statement_download_key', { p_id: STATEMENT });
    const { url, expires_at } = (await res.json()) as { url: string; expires_at: string };
    expect(url.startsWith('https://api.test/v1/earnings/statements/file/')).toBe(true);
    const mins = (Date.parse(expires_at) - Date.now()) / 60000;
    expect(mins).toBeGreaterThan(LINK_MINUTES - 1);
    expect(mins).toBeLessThanOrEqual(LINK_MINUTES);

    const pdf = await open(url);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('Content-Type')).toBe('application/pdf');
    expect(pdf.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await pdf.text()).toBe('%PDF-1.4 statement');
  });
});

describe('GET /file/:token', () => {
  const tokenFor = (claim: Parameters<typeof signUpload>[1], secret = SECRET) => signUpload(secret, claim);
  const later = () => Math.floor(Date.now() / 1000) + 60;

  it('refuses an expired link', async () => {
    const t = await tokenFor({ k: KEY, max: 0, exp: Math.floor(Date.now() / 1000) - 1, use: 'statement' });
    expect((await statements.request(`/file/${t}`, {}, env)).status).toBe(403);
  });

  it('refuses a link signed with another key', async () => {
    const t = await tokenFor({ k: KEY, max: 0, exp: later(), use: 'statement' }, 'other-key');
    expect((await statements.request(`/file/${t}`, {}, env)).status).toBe(403);
  });

  it('refuses book upload and book read tokens, and statement links outside statements/', async () => {
    for (const claim of [
      { k: KEY, max: 10, exp: later() },
      { k: KEY, max: 0, exp: later(), use: 'get' as const },
      { k: 'live/book-1/key.json', max: 0, exp: later(), use: 'statement' as const },
    ]) {
      const t = await tokenFor(claim);
      expect((await statements.request(`/file/${t}`, {}, env)).status).toBe(403);
    }
    expect(BOOKS.get).not.toHaveBeenCalled();
  });

  it('answers 404 when the file is gone', async () => {
    const t = await tokenFor({ k: `statements/${USER}/gone.pdf`, max: 0, exp: later(), use: 'statement' });
    expect((await statements.request(`/file/${t}`, {}, env)).status).toBe(404);
  });
});
