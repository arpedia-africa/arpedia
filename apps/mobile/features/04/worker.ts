// The api Worker's reader routes (/v1/reader, flow 04 Server): devices, keys, downloads.
// The caller's Supabase JWT goes along; the Worker decides with it.
import * as Device from 'expo-device';
import { timedFetch } from '@/lib/network';
import { supabase } from '@/lib/supabase';
import { markMaintenance } from '../16/config';
import { devicePublicKey, saveDeviceId, savedDeviceId } from './crypto';

const API = process.env.EXPO_PUBLIC_API_URL ?? '';

export class WorkerError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}

/** No answer, or none in time: the phone's own copy is used if there is one, else Try again. */
export const unreachable = (e: unknown) =>
  e instanceof WorkerError && (e.code === 'offline' || e.code === 'slow' || e.code === 'maintenance');

/** Runs `go` for at most `ms`, then stops it: a weak connection never leaves the book opening forever. */
export async function within<T>(ms: number, go: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    t = setTimeout(() => {
      no(new WorkerError('slow', 0));
      stop.abort();
    }, ms);
  });
  try {
    return await Promise.race([go(stop.signal), late]);
  } finally {
    clearTimeout(t);
  }
}
const CALL_MS = 20_000;

const call = <T>(path: string, body: unknown) => within(CALL_MS, (signal) => ask<T>(path, body, signal));

async function ask<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new WorkerError('signed_out', 401);
  let res: Response;
  try {
    res = await timedFetch(`${API}/v1/reader${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    throw new WorkerError('offline', 0);
  }
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string | null };
  // Maintenance (flow 16 rule 26): the maintenance screen, not an error; books on the phone still open.
  if (res.status === 503 && json.error === 'maintenance') markMaintenance(json.message ?? null);
  if (!res.ok) throw new WorkerError(json.error ?? 'failed', res.status);
  return json;
}

export interface SealedKey {
  chapter_uid: string | null;
  key: string;
}
export interface Licence {
  book_id: string;
  revision_id: string;
  device_id: string;
  issued_at: string;
  valid_until: string;
  chapter_uids: (string | null)[];
}
export interface KeysResponse {
  keys: SealedKey[];
  licence: Licence;
  signature: string;
  server_time: string;
}
export interface DownloadResponse extends KeysResponse {
  files: { path: string; url: string }[];
  expires_at: string;
}

/** Register this phone once (or again after its key changed) and remember the device id. */
export async function deviceId(): Promise<string> {
  const have = await savedDeviceId();
  if (have) return have;
  const public_key = await devicePublicKey();
  const name = [Device.manufacturer, Device.modelName].filter(Boolean).join(' ') || 'Android phone';
  const r = await call<{ device_id: string }>('/devices', { name: name.slice(0, 80), public_key });
  await saveDeviceId(r.device_id);
  return r.device_id;
}

export const fetchKeys = (b: {
  book_id: string;
  revision_id: string;
  device_id: string;
  chapter_uids?: string[];
  online?: boolean;
}) => call<KeysResponse>('/keys', b);

export const fetchDownload = (b: {
  book_id: string;
  revision_id: string;
  device_id: string;
  scope: 'whole' | 'owned';
  /** Reading online: works past the 3-device download limit (flow 10 rule 31). */
  online?: boolean;
}) => call<DownloadResponse>('/download', b);

/** Links only (a prefetch): no keys, no licence, nothing counted. */
export const fetchLinks = (b: {
  book_id: string;
  revision_id: string;
  device_id: string;
  scope: 'whole' | 'owned';
}) =>
  call<Pick<DownloadResponse, 'files' | 'expires_at'>>('/download', { ...b, online: true, prefetch: true });
