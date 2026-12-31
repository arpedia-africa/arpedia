import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../env';

const rpc = vi.fn();
const staffRow = vi.fn();
const getUserById = vi.fn();
const generateLink = vi.fn();
const updateUserById = vi.fn();
const signOut = vi.fn();
const verifyOtp = vi.fn();
const signInWithPassword = vi.fn();
const query = { select: () => query, eq: () => query, maybeSingle: staffRow };
vi.mock('../../db', () => ({
  serviceDb: () => ({
    rpc,
    from: () => query,
    auth: {
      verifyOtp,
      signInWithPassword,
      admin: { getUserById, generateLink, updateUserById, signOut },
    },
  }),
}));

const { default: reset } = await import('./staff-password-reset');

const live = {
  APP_ENV: 'production',
  ADMIN_URL: 'https://admin.example',
  RESEND_API_KEY: 're_x',
} as Env;
const waits: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => void waits.push(p),
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const post = (path: string, body: unknown, env = live) =>
  reset.request(
    path,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    env,
    ctx,
  );
const send = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  waits.length = 0;
  vi.stubGlobal('fetch', send);
  send.mockResolvedValue({ ok: true, status: 200 });
  rpc.mockImplementation((fn: string) =>
    Promise.resolve({ data: fn === 'worker_user_by_email' ? 'u1' : true, error: null }),
  );
  staffRow.mockResolvedValue({ data: { user_id: 'u1' }, error: null });
  getUserById.mockResolvedValue({ data: { user: { recovery_sent_at: null } }, error: null });
  generateLink.mockResolvedValue({ data: { properties: { hashed_token: 'tok' } }, error: null });
  verifyOtp.mockResolvedValue({
    data: { user: { id: 'u1', email: 'a@b.co' }, session: { access_token: 'link' } },
    error: null,
  });
  updateUserById.mockResolvedValue({ error: null });
  signOut.mockResolvedValue({ error: null });
  signInWithPassword.mockResolvedValue({
    data: { session: { access_token: 'a', refresh_token: 'r' } },
    error: null,
  });
});

describe('asking for a staff reset link (flow 16 rule 7)', () => {
  it('emails staff a console link', async () => {
    const res = await post('/', { email: ' A@b.co ' });
    expect(await res.json()).toEqual({ ok: true });
    await Promise.all(waits);
    const mail = JSON.parse(send.mock.calls[0]![1].body);
    expect(mail.to).toBe('a@b.co');
    expect(mail.text).toContain('https://admin.example/sign-in/new-password?token=tok');
  });

  it.each([
    ['an unknown email', () => rpc.mockResolvedValue({ data: null, error: null })],
    ['a reader or disabled staff', () => staffRow.mockResolvedValue({ data: null, error: null })],
    [
      'a second ask within a minute',
      () =>
        getUserById.mockResolvedValue({
          data: { user: { recovery_sent_at: new Date().toISOString() } },
          error: null,
        }),
    ],
  ])('%s gets the same answer and no email', async (_name, arrange) => {
    arrange();
    const res = await post('/', { email: 'a@b.co' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await Promise.all(waits);
    expect(generateLink).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('saving the new password', () => {
  const body = { token_hash: 'tok', password: 'a-long-staff-password' };

  it('saves it, ends every session and returns a fresh one', async () => {
    const res = await post('/complete', body);
    expect(await res.json()).toEqual({ access_token: 'a', refresh_token: 'r' });
    expect(updateUserById).toHaveBeenCalledWith('u1', { password: body.password });
    expect(signOut).toHaveBeenCalledWith('link', 'global');
  });

  it('a short password does not use up the link', async () => {
    expect((await post('/complete', { ...body, password: 'short' })).status).toBe(400);
    expect(verifyOtp).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a used link',
      () => verifyOtp.mockResolvedValue({ data: { user: null, session: null }, error: { status: 403 } }),
    ],
    ['a link older than 30 minutes', () => rpc.mockResolvedValue({ data: false, error: null })],
    ["a reader's reset link", () => staffRow.mockResolvedValue({ data: null, error: null })],
  ])('%s is refused and changes nothing', async (_name, arrange) => {
    arrange();
    expect((await post('/complete', body)).status).toBe(410);
    expect(updateUserById).not.toHaveBeenCalled();
  });
});
