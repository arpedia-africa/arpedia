// Reader keys and downloads (docs/prd/04-reading.md Server, rules 4, 70–72): register a device,
// release the keys a reader is entitled to (wrapped to the device's RSA-OAEP public key), and sign
// short-lived links to the encrypted files. entitled_chapters runs with the reader's JWT, so the
// database decides which chapters; the service role only reads the wrapped keys for those.
import { keyLabel, licenceTerms, LICENSE_DAYS, unwrapKey } from '@arpedia/core';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { requireUser } from '../../auth';
import { serviceDb } from '../../db';
import type { AppEnv } from '../../env';
import { keysLimitKey, overLimit } from '../../ratelimit';
import { rpcError, userDb } from '../12/http';
import { signUpload } from '../12/tokens';
import { maintenance } from '../16/app-config';

const reading = new Hono<AppEnv>();
reading.use('*', requireUser);

// Flow 16 rule 26 (spec check 16-13): maintenance mode blocks reading books that are not on the
// phone. Keys and file links stop here; downloaded books keep their keys on the phone and open.
const refuseInMaintenance: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = await maintenance(c.env);
  if (m.on) return c.json({ error: 'maintenance', message: m.message }, 503);
  await next();
};
reading.use('/keys', refuseInMaintenance);
reading.use('/download', refuseInMaintenance);

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
const DAY = 86_400_000;

/** P0001 errors carry the code as the message (flow 03 convention). */
const CODE_STATUS: Record<string, 400 | 403 | 404 | 409 | 429> = {
  not_found: 404,
  not_available: 403,
  stale_revision: 409,
  bad_device: 403,
  device_limit: 409,
  rate_limited: 429,
};
const fail = (c: Context<AppEnv>, e: { code?: string; message: string }) =>
  e.code === 'P0001' ? c.json({ error: e.message }, CODE_STATUS[e.message] ?? 400) : rpcError(c, e);

// ─── POST /devices {name, public_key} → {device_id} ─────────────────────────
const DeviceBody = z.object({
  name: z.string().trim().min(1).max(80),
  // SPKI, base64 (RSA-OAEP 2048 or 3072).
  public_key: z.string().min(100).max(2000),
});

reading.post('/devices', async (c) => {
  const body = DeviceBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'bad_request' }, 400);
  try {
    await importDeviceKey(body.data.public_key);
  } catch {
    return c.json({ error: 'bad_public_key' }, 400);
  }
  const { data, error } = await serviceDb(c.env).rpc('worker_register_device', {
    p_user: c.var.user.sub,
    p_name: body.data.name,
    p_public_key: body.data.public_key,
  });
  if (error) return fail(c, error);
  return c.json({ device_id: data });
});

const importDeviceKey = (spki: string) =>
  crypto.subtle.importKey('spki', unb64(spki), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);

// ─── Key bundle (shared by /keys and /download) ─────────────────────────────
// z.guid: any 8-4-4-4-12 id (seed ids are not RFC 4122 variants; the database checks they exist).
const KeysBody = z.object({
  book_id: z.guid(),
  revision_id: z.guid(),
  device_id: z.guid(),
  chapter_uids: z.array(z.guid()).max(500).optional(),
  /** Reading online (opening the book), not an offline download. */
  online: z.boolean().optional(),
});

interface Bundle {
  revision_id: string;
  book_id: string;
  artifact_prefix: string | null;
  keys: { chapter_uid: string | null; wrapped_key: string }[];
  chapters: { chapter_uid: string; ord: number; free_file: string | null; full_file: string | null }[];
}

/** Who may read what, on which phone: the database decides as the reader, the device must be theirs. */
async function entitlement(c: Context<AppEnv>, body: z.infer<typeof KeysBody>) {
  const db = serviceDb(c.env);
  const [ent, dev] = await Promise.all([
    userDb(c).rpc('entitled_chapters', { p_book: body.book_id, p_revision: body.revision_id }),
    db
      .from('devices')
      .select('id, public_key, revoked_at')
      .eq('id', body.device_id)
      .eq('user_id', c.var.user.sub)
      .maybeSingle(),
  ]);
  if (ent.error) return { error: ent.error };
  const allowed = ent.data as {
    revision_id: string;
    all: boolean;
    chapter_uids: string[];
    partial_uids: string[];
  };
  if (allowed.revision_id !== body.revision_id)
    return { error: { code: 'P0001', message: 'stale_revision' } };
  const wanted = body.chapter_uids
    ? allowed.chapter_uids.filter((u) => body.chapter_uids!.includes(u))
    : allowed.chapter_uids;

  if (dev.error) return { error: dev.error };
  if (!dev.data || dev.data.revoked_at) return { error: { code: 'P0001', message: 'bad_device' } };
  return { error: null, db, allowed, wanted, device: dev.data };
}

/**
 * `also` runs beside the unwrapping with the bundle in hand (the download's file list).
 */
async function keyBundle<T = null>(
  c: Context<AppEnv>,
  body: z.infer<typeof KeysBody>,
  also?: (b: Bundle) => Promise<T>,
) {
  // 1. Which chapters, and whose device.
  const e = await entitlement(c, body);
  if (e.error) return { error: e.error };
  const { db, allowed, wanted, device } = e;

  // 2. The licence counts towards the device limit.
  const issued = Date.now();
  let validUntil = issued + LICENSE_DAYS * DAY;
  const lic = await db.rpc('worker_record_license', {
    p_user: c.var.user.sub,
    p_device: body.device_id,
    p_book: body.book_id,
    p_revision: body.revision_id,
    p_valid_until: new Date(validUntil).toISOString(),
  });
  if (lic.error) {
    // Flow 10 rule 31: past the download limit, reading online still works (short, unrecorded).
    if (lic.error.code !== 'P0001' || lic.error.message !== 'device_limit') return { error: lic.error };
    const terms = licenceTerms(issued, body.online ?? false, true);
    if (terms === 'device_limit') return { error: lic.error };
    validUntil = terms.validUntil;
  }

  // 3. Unwrap with the master key, re-wrap to the device. Plain keys exist only in this request.
  const bundle = await db.rpc('worker_key_bundle', { p_revision: body.revision_id, p_chapter_uids: wanted });
  if (bundle.error) return { error: bundle.error };
  const b = bundle.data as unknown as Bundle;
  const master = unb64(c.env.BOOK_MASTER_KEY);
  const more = also?.(b);
  more?.catch(() => undefined); // awaited below
  const deviceKey = await importDeviceKey(device.public_key);
  const keys = await Promise.all(
    b.keys.map(async (k) => {
      const raw = await unwrapKey(master, unb64(k.wrapped_key), keyLabel(b.revision_id, k.chapter_uid));
      const sealed = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, deviceKey, raw);
      raw.fill(0);
      return { chapter_uid: k.chapter_uid, key: b64(new Uint8Array(sealed)) };
    }),
  );

  const licence = {
    book_id: body.book_id,
    revision_id: body.revision_id,
    device_id: body.device_id,
    issued_at: new Date(issued).toISOString(),
    valid_until: new Date(validUntil).toISOString(),
    chapter_uids: keys.map((k) => k.chapter_uid),
  };
  return {
    error: null,
    bundle: b,
    allowed,
    wanted,
    keys,
    licence,
    signature: await sign(c, licence),
    also: more ? await more : null,
  };
}

/** HMAC over the licence (server-verifiable; the app keeps it with the keys). */
async function sign(c: Context<AppEnv>, licence: object) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('license:' + c.env.UPLOAD_SIGNING_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(JSON.stringify(licence)));
  return b64(new Uint8Array(mac));
}

// ─── POST /keys → {keys, licence, signature} ────────────────────────────────
reading.post('/keys', async (c) => {
  const body = KeysBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'bad_request' }, 400);
  if (await overLimit(c.env.KEYS_LIMIT, keysLimitKey(c.get('user').sub, body.data.device_id)))
    return c.json({ error: 'rate_limited' }, 429);
  const r = await keyBundle(c, body.data);
  if (r.error) return fail(c, r.error);
  return c.json({
    keys: r.keys,
    licence: r.licence,
    signature: r.signature,
    server_time: new Date().toISOString(),
  });
});

// ─── POST /download {…, scope} → {files, keys, licence, signature} ─────────
const DownloadBody = KeysBody.omit({ chapter_uids: true }).extend({
  scope: z.enum(['whole', 'owned']),
  /** Links to the (encrypted) files only, ahead of opening: no keys, and no licence is recorded. */
  prefetch: z.boolean().optional(),
});
const PACKAGE = ['manifest.json', 'META-INF/container.xml', 'content.opf', 'nav.xhtml', 'style.css'];
const URL_TTL_MINUTES = 10;

reading.post('/download', async (c) => {
  const body = DownloadBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'bad_request' }, 400);
  // Counted apart: looking at many book pages never stops one from opening.
  if (
    await overLimit(
      c.env.KEYS_LIMIT,
      keysLimitKey(c.get('user').sub, body.data.device_id) + (body.data.prefetch ? ':ahead' : ''),
    )
  )
    return c.json({ error: 'rate_limited' }, 429);
  const links = (b: Bundle, open: string[]) => fileLinks(c, b, body.data.scope === 'whole', open);

  if (body.data.prefetch) {
    const e = await entitlement(c, body.data);
    if (e.error) return fail(c, e.error);
    if (body.data.scope === 'whole' && !e.allowed.all) return c.json({ error: 'not_owned' }, 403);
    const bundle = await e.db.rpc('worker_key_bundle', {
      p_revision: body.data.revision_id,
      p_chapter_uids: [],
    });
    if (bundle.error) return fail(c, bundle.error);
    const l = await links(bundle.data as unknown as Bundle, e.allowed.chapter_uids);
    return l ? c.json(l) : c.json({ error: 'not_available' }, 409);
  }

  const images = (b: Bundle) => (b.artifact_prefix ? imagePaths(c, b.artifact_prefix) : Promise.resolve([]));
  const r = await keyBundle(c, body.data, images);
  if (r.error) return fail(c, r.error);
  if (body.data.scope === 'whole' && !r.allowed.all) return c.json({ error: 'not_owned' }, 403);
  const l = await fileLinks(c, r.bundle, body.data.scope === 'whole', r.allowed.chapter_uids, r.also ?? []);
  if (!l) return c.json({ error: 'not_available' }, 409);
  return c.json({
    ...l,
    keys: r.keys,
    licence: r.licence,
    signature: r.signature,
    server_time: new Date().toISOString(),
  });
});

async function imagePaths(c: Context<AppEnv>, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const list = await c.env.BOOKS.list({ prefix: prefix + 'img/', cursor });
    for (const o of list.objects) out.push(o.key.slice(prefix.length));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return out;
}

/**
 * Read links for the files in scope: the package, every free file, and the full files of chapters the
 * reader can open. Images ride along (ciphertext; locked ones open only with a chapter key the reader
 * doesn't hold). Null when the revision has no files.
 */
async function fileLinks(
  c: Context<AppEnv>,
  bundle: Bundle,
  whole: boolean,
  openUids: string[],
  images?: string[],
) {
  const prefix = bundle.artifact_prefix;
  if (!prefix) return null;
  const open = new Set(openUids);
  const paths = new Set(PACKAGE);
  for (const ch of bundle.chapters) {
    if (ch.free_file) paths.add(ch.free_file);
    if (ch.full_file && (whole || open.has(ch.chapter_uid))) paths.add(ch.full_file);
  }
  for (const p of images ?? []) paths.add(p);

  // One read link per file (the objects route serves exactly the signed key), 10 minutes.
  const exp = Math.floor(Date.now() / 1000) + URL_TTL_MINUTES * 60;
  const origin = new URL(c.req.url).origin;
  const files = await Promise.all(
    [...paths].map(async (path) => {
      const token = await signUpload(c.env.UPLOAD_SIGNING_KEY, { k: prefix + path, max: 0, exp, use: 'get' });
      return { path, url: `${origin}/v1/books/objects/${token}/f` };
    }),
  );
  return { files, expires_at: new Date(exp * 1000).toISOString() };
}

export default reading;
