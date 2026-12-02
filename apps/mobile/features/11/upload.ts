import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, FileMode } from 'expo-file-system';
import { completeParts, isMultipart, missingParts, type UploadedPart } from '@arpedia/core';

// R2 multipart for files over 5 MB (flow 11 "Error" and "Offline" states, flow 12 rule 5; spec check
// 11-9 / 12-6). Each part is read from disk, not the whole file into memory, and every {part, etag}
// the Worker answers is saved at once, so Try again or coming back online sends only the missing
// parts. The signed upload link is the credential; see workers/api/src/routes/12/multipart.ts.

export interface MultipartState {
  upload_id: string;
  part_size: number;
  parts: UploadedPart[];
}

/** Why a file did not go up; `expired` asks for fresh links, `restart` drops the saved parts. */
export class UploadFailed extends Error {
  constructor(readonly kind: 'network' | 'expired' | 'restart' | 'too_large' | 'other') {
    super(kind);
  }
}

const fail = (status: number) =>
  new UploadFailed(
    status === 403 ? 'expired' : status === 409 ? 'restart' : status === 413 ? 'too_large' : 'other',
  );

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new UploadFailed('network');
  }
}

async function readSlice(uri: string, start: number, length: number): Promise<ArrayBuffer> {
  const h = new File(uri).open(FileMode.ReadOnly);
  try {
    h.offset = start;
    const bytes = await h.readBytes(length);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } finally {
    h.close();
  }
}

/**
 * Upload a file of `size` bytes from `uri` in parts. `state` is what an earlier try saved (or null);
 * `save` is called after every step with the state to keep (null once the upload is complete).
 */
export async function putMultipart(
  url: string,
  file: { uri: string; size: number },
  state: MultipartState | null,
  save: (s: MultipartState | null) => Promise<void>,
  onProgress?: (fraction: number) => void,
) {
  let s = state;
  if (!s) {
    const res = await send(`${url}/multipart`, { method: 'POST' });
    if (!res.ok) throw fail(res.status);
    const j = (await res.json()) as { upload_id: string; part_size: number };
    s = { upload_id: j.upload_id, part_size: j.part_size, parts: [] };
    await save(s);
  }
  const total = Math.max(1, Math.ceil(file.size / s.part_size));
  onProgress?.(s.parts.length / total);
  for (const slice of missingParts(file.size, s.parts, s.part_size)) {
    const body = await readSlice(file.uri, slice.start, slice.length);
    const res = await send(`${url}/multipart/${slice.part}?upload_id=${encodeURIComponent(s.upload_id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    });
    if (!res.ok) throw fail(res.status);
    const j = (await res.json()) as UploadedPart;
    s = { ...s, parts: [...s.parts, { part: j.part, etag: j.etag }] };
    await save(s);
    onProgress?.(s.parts.length / total);
  }
  const res = await send(`${url}/multipart/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_id: s.upload_id, parts: completeParts(s.parts) }),
  });
  if (!res.ok) throw fail(res.status);
  await save(null);
}

export { isMultipart };

// ---- The step 1 upload that has not finished yet, one per book (or one new book) ----

export type Slot = 'source' | 'cover';

export interface PendingUpload {
  /** Same files and details as the try that saved it. */
  fingerprint: string;
  book_id: string;
  revision_id: string;
  expires_at: string;
  uploads: { source: string; cover: string; converted?: string };
  done: Slot[];
  parts: Partial<Record<Slot, MultipartState>>;
}

const pendingKey = (uid: string, bookId: string | undefined) => `upload-pending:${uid}:${bookId ?? 'new'}`;

export async function loadPending(uid: string, bookId: string | undefined): Promise<PendingUpload | null> {
  try {
    const raw = await AsyncStorage.getItem(pendingKey(uid, bookId));
    return raw ? (JSON.parse(raw) as PendingUpload) : null;
  } catch {
    return null;
  }
}

export async function savePending(uid: string, bookId: string | undefined, p: PendingUpload | null) {
  try {
    if (p) await AsyncStorage.setItem(pendingKey(uid, bookId), JSON.stringify(p));
    else await AsyncStorage.removeItem(pendingKey(uid, bookId));
  } catch {
    // storage full or unavailable: the upload still works, it just can't resume after a restart
  }
}
