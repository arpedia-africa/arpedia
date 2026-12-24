import { Hono } from 'hono';
import { serviceDb } from '../../db';
import type { AppEnv } from '../../env';
import { coverWidth, serveCover } from '../12/images';

// Spec check 03-7, 05-7, 07-11: public book covers for the app (book band, Library, rooms, rails).
// `GET /v1/covers/{rev}` serves a revision's uploaded cover only when `public_cover_key` says readers
// can see that book (released, scheduled or unpublished; never drafts, books in review, taken-down,
// rejected or held under a claim). Uploads are untrusted, so only real JPEG, PNG or WebP bytes go out,
// typed from their own bytes. `{rev}` is a revision's id or a cover's own id (`coverUrl` uses the
// cover's). A released cover never changes (a new cover is a new upload), so phones and the edge may
// keep it a day; a takedown stops new fetches at once.
// `?w=120|240|480|960` serves that JPEG size from `cover/{rev}/` (flow 12 rules 17–18) when the seal
// made it, else the uploaded cover. Any other width is refused, so the edge cache can't be flooded.
const covers = new Hono<AppEnv>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

covers.get('/:rev', async (c) => {
  const rev = c.req.param('rev').toLowerCase();
  if (!UUID.test(rev)) return c.notFound();
  const { data: key, error } = await serviceDb(c.env).rpc('public_cover_key', { p_rev: rev });
  if (error) {
    console.error('[covers]', error.message);
    return c.json({ error: 'internal' }, 500);
  }
  if (!key) return c.notFound();
  const width = coverWidth(c.req.query('w'));
  if (width === undefined) return c.json({ error: 'invalid_request' }, 400);
  return (await serveCover(c.env, key, width, 'public, max-age=86400')) ?? c.notFound();
});

export default covers;
