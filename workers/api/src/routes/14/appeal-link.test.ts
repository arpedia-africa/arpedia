import { beforeEach, describe, expect, it, vi } from 'vitest';

// Spec check 14-20 (flow 14 rule 22): the appeal page from the decision email works signed out.
// The token rules are in the database (pgTAP 14_appeal_link_test.sql); this checks the page.
const rpc = vi.fn();
vi.mock('../../db', () => ({ serviceDb: () => ({ rpc }) }));
const { default: appeal } = await import('./appeal-link');

const T = 'ab'.repeat(24);
const env = { APP_ENV: 'production', SUPABASE_URL: 'http://db' };
const get = (t = T) => appeal.request(`/?t=${t}`, {}, env);
const send = (fields: Record<string, string>) =>
  appeal.request('/', { method: 'POST', body: new URLSearchParams(fields) }, env);

beforeEach(() => rpc.mockReset());

describe('GET /v1/appeal', () => {
  it('shows the decision, the end date and the form for an open link', async () => {
    rpc.mockResolvedValue({
      data: { state: 'open', action: 'suspend', ends_at: '2026-12-12T10:00:00Z' },
      error: null,
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('appeal_link_info', { p_token: T });
    const html = await res.text();
    expect(html).toContain('We suspended your account. It ends on 12 Dec.');
    expect(html).toContain(`name="t" value="${T}"`);
    expect(html).toContain('<textarea');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('says so for a used, closed or unknown link, and never asks the database for a malformed one', async () => {
    for (const [state, status, words] of [
      ['used', 200, 'We already have your appeal'],
      ['expired', 410, 'This appeal has closed'],
      ['invalid', 400, 'This link doesn’t work'],
    ] as const) {
      rpc.mockResolvedValue({ data: { state }, error: null });
      const res = await get();
      expect(res.status).toBe(status);
      expect(await res.text()).toContain(words);
    }
    rpc.mockReset();
    expect((await get('<script>')).status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('POST /v1/appeal', () => {
  it('sends the appeal with the token', async () => {
    rpc.mockResolvedValue({ data: 'appeal-id', error: null });
    const res = await send({ t: T, text: '  It was not spam  ' });
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('appeal_by_link', { p_token: T, p_text: 'It was not spam' });
    expect(await res.text()).toContain('We got your appeal');
  });

  it('asks for words first, keeps them escaped when too long, and does not call the database', async () => {
    expect((await send({ t: T, text: '   ' })).status).toBe(400);
    const long = await send({ t: T, text: '<b>' + 'x'.repeat(1000) });
    expect(long.status).toBe(400);
    const html = await long.text();
    expect(html).toContain('Please keep it under 1000 characters.');
    expect(html).toContain('&lt;b&gt;');
    expect(html).not.toContain('<b>x');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps a used link, a closed window and a bad link to their pages', async () => {
    for (const [message, status] of [
      ['link_used', 409],
      ['already_appealed', 409],
      ['appeal_window_closed', 410],
      ['invalid_link', 400],
    ] as const) {
      rpc.mockResolvedValue({ data: null, error: { message } });
      expect((await send({ t: T, text: 'Please look again' })).status).toBe(status);
    }
  });
});
