import { useCallback, useRef } from 'react';
import { BackHandler } from 'react-native';
import * as Crypto from 'expo-crypto';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { useQuery } from '@tanstack/react-query';
import { useFocusEffect, type Href } from 'expo-router';
import {
  chapterOutline,
  linkUsable,
  samplePreviewPages,
  sameUploadTitle,
  type ChapterEdit,
  type OutlineSource,
  type PreviewPageSample,
  type SampleWork,
} from '@arpedia/core';
import { ownCoverUri } from '@/lib/cover';
import { supabase } from '@/lib/supabase';
import { isNetworkError } from '../01/session';
import type { SourceType, SubmitValues } from './SubmitViews';
import { isMultipart, loadPending, putMultipart, savePending, UploadFailed, type Slot } from './upload';

// Guided submit (rules 17–23) over flow 12's Worker: POST /v1/books/upload → PUT the files to the
// signed links (R2 multipart over 5 MB, resumable: upload.ts) → POST /v1/books/finalize → poll /v1/books/status/:id → POST /v1/books/confirm →
// POST /v1/books/submit.

const api = process.env.EXPO_PUBLIC_API_URL ?? '';

export const SUBMIT = '/studio/submit' as Href;
export const submitStep = (step: 'processing' | 'chapters' | 'preview' | 'done', rev: string) =>
  `/studio/submit/${step}?rev=${rev}` as Href;
/** Step 1 again for a draft whose chapters were found: its file, cover and details as they stand. */
export const submitDetails = (rev: string) => `/studio/submit?rev=${rev}` as Href;
/** The chapters of a live book (`rev` is the one readers have). */
export const editChapters = (book: string, rev: string) =>
  `/studio/submit/chapters?book=${book}&rev=${rev}` as Href;

/** Android's back button does what the screen's own Back does. */
export function useStepBack(back: () => void) {
  const ref = useRef(back);
  ref.current = back;
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        ref.current();
        return true;
      });
      return () => sub.remove();
    }, []),
  );
}

const MB = 1024 * 1024;
export const SOURCE_LIMIT: Record<SourceType, number> = { docx: 50 * MB, epub: 50 * MB, pdf: 100 * MB };
export const COVER_LIMIT = 10 * MB;

const TYPES: Record<SourceType, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
};

export class SubmitError extends Error {}

export interface PickedFile {
  uri: string;
  name: string;
  size: number;
  type: string;
}

async function authHeader() {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token || !api) throw new SubmitError('Sign in again to continue.');
  return { Authorization: `Bearer ${token}` };
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${api}/v1/books${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(await authHeader()),
      ...(body === undefined ? null : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new SubmitError(plainError(json.error));
  return json;
}

/** Worker and RPC messages are for engineers; the author sees one plain line. */
function plainError(e: string | undefined) {
  if (!e) return 'Something went wrong. Try again.';
  if (/still open/.test(e)) return 'This book already has an upload in progress. Finish or replace it first.';
  if (/not an author/.test(e)) return 'Only approved authors can submit books.';
  if (/another revision/.test(e)) return 'This book already has an update in progress. Finish it first.';
  if (/changed meanwhile/.test(e)) return 'This book was updated meanwhile. Go back and open it again.';
  if (/already s(ent|ubmitted)|not ready to confirm/.test(e))
    return 'This book was already sent. See My books.';
  if (/closed/.test(e)) return 'This book can’t be updated. See My books for why.';
  if (/^[A-Z]/.test(e) && !e.includes(':')) return e; // already written for people
  return 'Something went wrong. Try again.';
}

export async function pickManuscript(source: SourceType): Promise<PickedFile | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: TYPES[source], copyToCacheDirectory: true });
  if (res.canceled || !res.assets[0]) return null;
  const f = res.assets[0];
  const ext = f.name.toLowerCase().split('.').pop();
  if (ext !== source) {
    throw new SubmitError(
      source === 'docx'
        ? 'Pick a Word file (.docx).'
        : source === 'epub'
          ? 'Pick an EPUB file.'
          : 'Pick a PDF file.',
    );
  }
  const size = f.size ?? 0;
  if (size > SOURCE_LIMIT[source]) {
    throw new SubmitError(`This file is over ${SOURCE_LIMIT[source] / MB} MB. Try a smaller one.`);
  }
  return { uri: f.uri, name: f.name, size, type: TYPES[source] };
}

export async function pickCover(): Promise<PickedFile | null> {
  const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1 });
  if (res.canceled || !res.assets[0]) return null;
  const a = res.assets[0];
  const type = a.mimeType ?? 'image/jpeg';
  if (type !== 'image/jpeg' && type !== 'image/png') throw new SubmitError('Use a JPG or PNG image.');
  const size = a.fileSize ?? 0;
  if (size > COVER_LIMIT) throw new SubmitError('This image is over 10 MB. Try a smaller one.');
  return { uri: a.uri, name: a.fileName ?? 'cover.jpg', size, type, ...dims(a) };
}

const dims = (a: { width: number; height: number }) => ({ width: a.width, height: a.height });

/** "1600 × 2560 · 1.2 MB", with a nudge when the cover is landscape or small. */
export function coverLine(c: PickedFile & { width?: number; height?: number }, size: string) {
  if (!c.width || !c.height) return size;
  const note =
    c.width > c.height ? ' · portrait works best' : c.height < 1600 ? ' · bigger looks sharper' : '';
  return `${c.width} × ${c.height} · ${size}${note}`;
}

const UPLOAD_FAILED = 'Upload didn’t finish. Check your connection and try again.';

/** One PUT with its SHA-256 (files of 5 MB and under, and the converted EPUB). */
async function putSingle(url: string, bytes: ArrayBuffer, type: string) {
  const sha = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  const hex = [...new Uint8Array(sha)].map((b) => b.toString(16).padStart(2, '0')).join('');
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PUT',
      headers: { ...(await authHeader()), 'Content-Type': type, 'X-Content-SHA256': hex },
      body: bytes,
    });
  } catch {
    throw new UploadFailed('network');
  }
  if (!res.ok)
    throw new UploadFailed(res.status === 403 ? 'expired' : res.status === 413 ? 'too_large' : 'other');
}

export async function putBytes(url: string, bytes: ArrayBuffer, type: string) {
  try {
    await putSingle(url, bytes, type);
  } catch (e) {
    throw new SubmitError(uploadMessage(e));
  }
}

function uploadMessage(e: unknown) {
  if (e instanceof SubmitError) return e.message;
  if (e instanceof UploadFailed && e.kind === 'too_large')
    return 'This file is too big to upload. Try a smaller one.';
  return UPLOAD_FAILED;
}

export interface UploadTicket {
  book_id: string;
  revision_id: string;
  expires_at: string;
  uploads: { source: string; cover: string; converted?: string };
}

export type ConvertSkipReason = 'conversion_failed' | 'out_of_memory' | 'too_large' | 'conversion_skipped';

/**
 * `words` is the phone's own count of a converted book (flow 12 rule 11): the Worker compares it with
 * its count at verify and logs `convert_drift` past 3%. The Worker's numbers always win.
 */
export const finalizeRevision = (
  rev: string,
  converted: boolean,
  reason?: ConvertSkipReason,
  words?: number,
) =>
  call<{ status: string }>('/finalize', {
    revision_id: rev,
    converted,
    ...(converted ? (words !== undefined ? { words } : {}) : { reason: reason ?? 'conversion_skipped' }),
  });

/**
 * Step 1 → 2: create the revision and upload the original and the cover. Word and EPUB are then
 * converted on the phone by step 2 (rule 18, `convert.ts`), which uploads the clean EPUB and
 * finalizes; `onConvert` saves that job first so it survives the app closing. PDF is never
 * converted on the phone: it is finalized here for the Arpedia team's desk (rule 18a).
 */
export async function uploadBook(
  v: SubmitValues,
  file: PickedFile,
  cover: PickedFile,
  bookId: string | undefined,
  replace: boolean | undefined,
  onConvert: (ticket: UploadTicket) => Promise<void>,
) {
  const uid = await userId();
  const fingerprint = JSON.stringify([
    v.source,
    v.title.trim(),
    v.subtitle.trim(),
    v.description.trim(),
    v.genres,
    file.uri,
    file.size,
    cover.uri,
    cover.size,
  ]);
  let p = await loadPending(uid, bookId);
  let replaceDraft = replace;
  let target = bookId;
  if (p && p.fingerprint !== fingerprint) {
    // Other files or details than the try that stopped: start again over that draft. A new book with
    // another title is another book: it gets its own, and the earlier one stays as it is.
    if (bookId || sameUploadTitle(p.fingerprint, fingerprint)) {
      target = p.book_id;
      replaceDraft = true;
    }
    p = null;
  }
  if (p && !linkUsable(p.expires_at)) {
    const fresh = await refreshLinks(p.revision_id);
    if (fresh) p = { ...p, expires_at: fresh.expires_at, uploads: fresh.uploads };
    else {
      target = p.book_id;
      replaceDraft = true;
      p = null;
    }
  }
  if (!p) {
    const ticket = await call<UploadTicket>('/upload', {
      ...(target ? { book_id: target } : {}),
      meta: {
        source_type: v.source,
        title: v.title.trim(),
        ...(v.subtitle.trim() ? { subtitle: v.subtitle.trim() } : {}),
        description: v.description.trim(),
        genres: v.genres,
        // Continue on a draft whose upload never finished: the new upload closes that draft.
        ...(replaceDraft ? { replace: true } : {}),
      },
    });
    p = { fingerprint, ...ticket, done: [], parts: {} };
    await savePending(uid, bookId, p);
  }

  const files: Record<Slot, PickedFile> = { source: file, cover };
  for (const slot of ['source', 'cover'] as const) {
    if (p.done.includes(slot)) continue;
    const f = files[slot];
    const url = p.uploads[slot];
    try {
      if (isMultipart(f.size)) {
        await putMultipart(url, f, p.parts[slot] ?? null, async (st) => {
          p = { ...p!, parts: { ...p!.parts, [slot]: st ?? undefined } };
          await savePending(uid, bookId, p);
        });
      } else {
        await putSingle(url, await (await fetch(f.uri)).arrayBuffer(), f.type);
      }
    } catch (e) {
      if (e instanceof UploadFailed && e.kind === 'expired')
        p = { ...p, expires_at: new Date(0).toISOString() };
      if (e instanceof UploadFailed && e.kind === 'restart')
        p = { ...p, parts: { ...p.parts, [slot]: undefined } };
      await savePending(uid, bookId, p);
      throw new SubmitError(uploadMessage(e));
    }
    p = { ...p, done: [...p.done, slot] };
    await savePending(uid, bookId, p);
  }

  const ticket: UploadTicket = {
    book_id: p.book_id,
    revision_id: p.revision_id,
    expires_at: p.expires_at,
    uploads: p.uploads,
  };
  if (v.source !== 'pdf' && ticket.uploads.converted) await onConvert(ticket);
  else await finalizeRevision(ticket.revision_id, false, 'conversion_skipped');
  await savePending(uid, bookId, null);
  return ticket.revision_id;
}

async function userId() {
  const { data } = await supabase.auth.getSession();
  const id = data.session?.user.id;
  if (!id) throw new SubmitError('Sign in again to continue.');
  return id;
}

/**
 * Fresh signed links for a draft still at the upload step (`POST /v1/books/upload-urls`), so a
 * resume after the 15-minute links ran out keeps its revision and the parts already sent. Null
 * when that draft has moved on or is gone; a network error throws.
 */
export async function refreshLinks(
  rev: string,
): Promise<Pick<UploadTicket, 'expires_at' | 'uploads'> | null> {
  let res: Response;
  try {
    res = await fetch(`${api}/v1/books/upload-urls`, {
      method: 'POST',
      headers: { ...(await authHeader()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision_id: rev }),
    });
  } catch {
    throw new SubmitError(UPLOAD_FAILED);
  }
  if (res.status === 404 || res.status === 409) return null;
  if (!res.ok) throw new SubmitError(UPLOAD_FAILED);
  return (await res.json()) as Pick<UploadTicket, 'expires_at' | 'uploads'>;
}

export interface RevisionStatus {
  revision_id: string;
  status: string;
  draft_step: 'upload' | 'converting' | 'checking' | 'chapters' | 'preview' | null;
  readiness: number | null;
  words: number | null;
  pages: number | null;
  price_credits: number | null;
  preview_percent: number | null;
  desk_reason: string | null;
  sent_back_note: string | null;
  chapters_confirmed: boolean;
  /** Stage → time stamped (flow 12): `file_read` … `screened` while the Worker verifies. */
  steps?: Record<string, string> | null;
  blocking: boolean;
  flags: {
    id: string;
    check_key: string;
    blocking: boolean;
    message: string;
    suggestion: string | null;
    location: { ord?: number } | null;
  }[];
}

const retry = (n: number, e: unknown) => n < 2 && isNetworkError(e);

/** Revision status; polls every 3 s while the Worker works, every 15 s while it's with the desk. */
export function useRevisionStatus(rev: string | undefined) {
  return useQuery({
    queryKey: ['revision-status', rev],
    enabled: !!rev,
    retry,
    queryFn: () => call<RevisionStatus>(`/status/${rev}`),
    refetchInterval: (q) => {
      const d = q.state.data;
      if (!d || d.status === 'processing' || (d.status === 'draft' && !isChaptersReady(d))) return 3000;
      return d.status === 'with_desk' || d.status === 'needs_fixes' ? 15_000 : false;
    },
  });
}

export const isChaptersReady = (d: Pick<RevisionStatus, 'status' | 'draft_step'>) =>
  d.status === 'draft' && (d.draft_step === 'chapters' || d.draft_step === 'preview');

/** The working copy behind a short-lived link the Worker signs for the book's author. */
async function workCopy<T>(rev: string): Promise<T> {
  const link = await call<{ book_url: string }>('/preview-url', { revision_id: rev });
  const res = await fetch(link.book_url);
  if (!res.ok) throw new SubmitError('Couldn’t load your book.');
  return (await res.json()) as T;
}

/**
 * Every chapter with its paragraphs, to arrange. Edits are places in this exact list, so it is never
 * fetched again behind the screen; saving drops it.
 */
export function useRevisionOutline(rev: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['revision-outline', rev],
    enabled: !!rev && enabled,
    retry,
    staleTime: Infinity,
    queryFn: async () => chapterOutline(await workCopy<OutlineSource>(rev!)),
  });
}

export const confirmChapters = (rev: string, edits: ChapterEdit[]) =>
  call<{ words: number; pages: number; price_credits: number; readiness: number }>('/confirm', {
    revision_id: rev,
    edits,
  });

/** Changed chapters of a live book: a new draft to preview and send; readers keep the live one. */
export const arrangeLive = (book: string, rev: string, edits: ChapterEdit[]) =>
  call<{ revision_id: string }>('/arrange', { book_id: book, base_revision_id: rev, edits });

/** Drops chapter changes that weren't sent; the live book stays as it is. */
export async function discardArrangement(rev: string) {
  const { error } = await supabase.rpc('discard_arrangement', { p_rev: rev });
  if (error)
    throw new SubmitError(
      isNetworkError(error) ? 'You’re offline. Connect to discard the changes.' : plainError(error.message),
    );
}

/** The Submit button is off until the author ticks "I own the rights to this book", so that is sent too. */
export const submitRevision = (rev: string) =>
  call<{ status: string }>('/submit', { revision_id: rev, rights_confirmed: true });

/**
 * Rule 21: the first page, a middle page and the preview-end page, from the working copy the Worker's
 * `/v1/books/preview-url` signs for the book's author. Empty when nothing is readable; an error
 * (offline, link refused, copy not ready) leaves the step without cards.
 */
export function useRevisionPreviewPages(rev: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['revision-preview-pages', rev],
    enabled: !!rev && enabled,
    retry,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<PreviewPageSample[]> => samplePreviewPages(await workCopy<SampleWork>(rev!)),
  });
}

/** Step 1 again: the draft's title, subtitle, genres and description, without sending the file again. */
export async function saveDraftDetails(rev: string, v: SubmitValues) {
  const { error } = await supabase.rpc('author_draft_details', {
    p_rev: rev,
    p_meta: {
      title: v.title.trim(),
      subtitle: v.subtitle.trim(),
      description: v.description.trim(),
      genres: v.genres,
    },
  });
  if (error)
    throw new SubmitError(
      isNetworkError(error) ? 'You’re offline. Connect to save your changes.' : plainError(error.message),
    );
}

/** Step 1 again: another cover for a draft, keeping its file and chapters. */
export async function saveDraftCover(rev: string, cover: PickedFile) {
  const t = await call<{ cover_token: string; upload: string }>('/staff-edit/cover', { revision_id: rev });
  await putBytes(t.upload, await (await fetch(cover.uri)).arrayBuffer(), cover.type);
  await call('/staff-edit/set-cover', { revision_id: rev, cover_token: t.cover_token });
}

/** The draft's cover as uploaded, on the phone, to send again beside a new manuscript. */
export async function draftCoverFile(coverKey: string): Promise<PickedFile> {
  const url = ownCoverUri(coverKey)?.replace(/\?.*$/, '');
  try {
    const res = await fetch(url!, { headers: await authHeader() });
    if (!res.ok) throw new Error(String(res.status));
    const bytes = new Uint8Array(await res.arrayBuffer());
    const type = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
    const f = new File(Paths.cache, 'draft-cover');
    f.create({ overwrite: true });
    f.write(bytes);
    return { uri: f.uri, name: 'Your cover', size: bytes.byteLength, type };
  } catch {
    throw new SubmitError('Couldn’t get your cover ready. Check your connection, or choose the cover again.');
  }
}

/** The book a revision belongs to (title for the bands), and what step 1 needs to open again. */
export function useRevisionBook(rev: string | undefined) {
  return useQuery({
    queryKey: ['revision-book', rev],
    enabled: !!rev,
    retry,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('book_revisions')
        .select(
          'id, book_id, source_type, submitted_at, revision_no, status, arrangement, cover_key, meta, books!book_revisions_book_id_fkey ( id, title, subtitle, description, genres, is_free )',
        )
        .eq('id', rev!)
        .single();
      if (error) throw error;
      return data;
    },
  });
}
