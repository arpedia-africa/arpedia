import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../env';

const rpc = vi.fn();
const signInWithPassword = vi.fn();
const serviceDb = vi.fn(() => ({ rpc, auth: { signInWithPassword } }));
vi.mock('../../db', () => ({ serviceDb }));

const { default: signIn } = await import('./staff-sign-in');

const env = { SUPABASE_URL: 'http://x', SUPABASE_SERVICE_ROLE_KEY: 'k' } as Env;
const post = (body: unknown, headers: Record<string, string> = {}) =>
  signIn.request(
    '/',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env,
  );

beforeEach(() => {
  rpc.mockReset();
  // The re-check after a counted failure: not locked yet unless a test says so.
  rpc.mockResolvedValue({ data: false, error: null });
  signInWithPassword.mockReset();
  serviceDb.mockClear();
});

describe('password sign-in with the per-email lockout (spec check 01-3)', () => {
  it('a locked email is refused before the password is tried', async () => {
    rpc.mockResolvedValueOnce({ data: true, error: null });
    const res = await post({ email: ' Ngozi@Example.com ', password: 'pw' });
    expect(res.status).toBe(423);
    expect(await res.json()).toEqual({ error: 'locked' });
    expect(rpc).toHaveBeenCalledWith('staff_signin_locked', { p_email: 'ngozi@example.com' });
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it('a wrong password is counted and refused', async () => {
    rpc
      .mockResolvedValueOnce({ data: false, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    signInWithPassword.mockResolvedValue({ data: { session: null }, error: { status: 400 } });
    const res = await post({ email: 'ngozi@example.com', password: 'nope' });
    expect(res.status).toBe(401);
    expect(rpc).toHaveBeenCalledWith('note_staff_signin_failure', { p_email: 'ngozi@example.com' });
  });

  it('the 5th wrong password is answered with the lockout, not a plain refusal (#72 row 25)', async () => {
    rpc
      .mockResolvedValueOnce({ data: false, error: null })
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: true, error: null });
    signInWithPassword.mockResolvedValue({ data: { session: null }, error: { status: 400 } });
    const res = await post({ email: 'ngozi@example.com', password: 'nope' });
    expect(res.status).toBe(423);
    expect(await res.json()).toEqual({ error: 'locked' });
    expect(rpc).toHaveBeenNthCalledWith(2, 'note_staff_signin_failure', { p_email: 'ngozi@example.com' });
    expect(rpc).toHaveBeenLastCalledWith('staff_signin_locked', { p_email: 'ngozi@example.com' });
  });

  it('a deleted account with the right password is told so and not counted (#72 row 13)', async () => {
    rpc
      .mockResolvedValueOnce({ data: false, error: null })
      .mockResolvedValueOnce({ data: { reason: 'deleted' }, error: null });
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { status: 400, code: 'user_banned' },
    });
    const res = await post({ email: 'ngozi@example.com', password: 'pw' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'deleted' });
    expect(rpc).toHaveBeenLastCalledWith('sign_in_block', {
      p_email: 'ngozi@example.com',
      p_password: 'pw',
    });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('a suspended account with the right password hears until when, and is not counted (14-20)', async () => {
    rpc
      .mockResolvedValueOnce({ data: false, error: null })
      .mockResolvedValueOnce({ data: { reason: 'suspended', ends_at: '2026-12-12T09:00:00Z' }, error: null });
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { status: 400, code: 'user_banned' },
    });
    const res = await post({ email: 'ngozi@example.com', password: 'pw' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'suspended', ends_at: '2026-12-12T09:00:00Z' });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('a banned account with the right password is told so, and is not counted (14-20)', async () => {
    rpc
      .mockResolvedValueOnce({ data: false, error: null })
      .mockResolvedValueOnce({ data: { reason: 'banned' }, error: null });
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { status: 400, code: 'user_banned' },
    });
    const res = await post({ email: 'ngozi@example.com', password: 'pw' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'banned' });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('a banned email with a wrong password is refused and counted like any other', async () => {
    rpc
      .mockResolvedValueOnce({ data: false, error: null })
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { status: 400, code: 'user_banned' },
    });
    const res = await post({ email: 'ngozi@example.com', password: 'nope' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'refused' });
    expect(rpc).toHaveBeenCalledWith('note_staff_signin_failure', { p_email: 'ngozi@example.com' });
  });

  it("Supabase's own limit is passed on and not counted", async () => {
    rpc.mockResolvedValueOnce({ data: false, error: null });
    signInWithPassword.mockResolvedValue({ data: { session: null }, error: { status: 429 } });
    const res = await post({ email: 'ngozi@example.com', password: 'pw' });
    expect(res.status).toBe(429);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('a good password returns the session and forwards the caller IP', async () => {
    rpc.mockResolvedValueOnce({ data: false, error: null });
    signInWithPassword.mockResolvedValue({
      data: { session: { access_token: 'a', refresh_token: 'r' } },
      error: null,
    });
    const res = await post(
      { email: 'ngozi@example.com', password: 'pw' },
      { 'CF-Connecting-IP': '102.89.1.2' },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: 'a', refresh_token: 'r' });
    expect(serviceDb).toHaveBeenCalledWith(env, { 'Sb-Forwarded-For': '102.89.1.2' });
  });

  it('an Auth outage is not counted as a wrong password', async () => {
    rpc.mockResolvedValueOnce({ data: false, error: null });
    signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { status: 503, message: 'down' },
    });
    await expect(post({ email: 'ngozi@example.com', password: 'pw' })).resolves.toHaveProperty('status', 500);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('missing fields are refused without a lookup', async () => {
    const res = await post({ email: '', password: 'pw' });
    expect(res.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });
});
