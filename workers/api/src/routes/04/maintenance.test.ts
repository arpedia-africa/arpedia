import { beforeEach, describe, expect, it, vi } from 'vitest';

// Spec check 16-13 (flow 16 rule 26): while maintenance mode is on, the Worker releases no reading
// keys or file links, so only books already on the phone open. Anything else about /keys and
// /download is unchanged (a bad body still answers 400 when maintenance is off).
const rpc = vi.fn();
vi.mock('../../db', () => ({ serviceDb: () => ({ rpc }) }));
vi.mock('@arpedia/core/jwt', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifySupabaseJwt: vi.fn(async () => ({ sub: '11111111-2222-4333-8444-555555555555' })),
}));

const { default: reading } = await import('./reading');
const { resetConfigCache } = await import('../16/app-config');

const config = (on: boolean) => ({
  data: {
    android_min_version: null,
    ios_min_version: null,
    force_update: false,
    maintenance: { on, message: 'Back in about 30 minutes.' },
    flag_rules: [],
    copy: {},
  },
  error: null,
});
const post = (path: string) =>
  reading.request(
    path,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: '{}',
    },
    { APP_ENV: 'production', SUPABASE_URL: 'http://db' },
  );

beforeEach(() => {
  rpc.mockReset();
  resetConfigCache();
});

describe('maintenance mode', () => {
  it('refuses keys and downloads with the message', async () => {
    rpc.mockResolvedValue(config(true));
    for (const path of ['/keys', '/download']) {
      const res = await post(path);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'maintenance', message: 'Back in about 30 minutes.' });
    }
    expect(rpc).toHaveBeenCalledWith('get_app_config', {});
  });

  it('lets them through when it is off', async () => {
    rpc.mockResolvedValue(config(false));
    expect((await post('/keys')).status).toBe(400);
    expect((await post('/download')).status).toBe(400);
  });

  it('counts a config it cannot load as off', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    expect((await post('/keys')).status).toBe(400);
  });

  it('never blocks registering the device', async () => {
    rpc.mockResolvedValue(config(true));
    expect((await post('/devices')).status).toBe(400);
  });
});
