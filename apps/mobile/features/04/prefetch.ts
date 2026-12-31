// Books open at once because the first files are already on the phone (flow 04 rule 2): the book page
// and Continue reading ask for them early. Never registers a phone, uses a download slot or counts
// a read; the keys still come only when the reader opens the book.
import { useEffect } from 'react';
import { onlineManager, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { BookFiles } from './bookfiles';
import { savedDeviceId } from './crypto';
import { fetchReaderState, readerKey, type ReaderState } from './state';

const AGAIN_MS = 10 * 60_000;
const warmed = new Map<string, number>();

async function warmBook(qc: QueryClient, bookId: string) {
  if (!onlineManager.isOnline() || Date.now() - (warmed.get(bookId) ?? 0) < AGAIN_MS) return;
  warmed.set(bookId, Date.now());
  try {
    const st = await qc.fetchQuery({
      queryKey: readerKey(bookId),
      queryFn: () => fetchReaderState(bookId),
      staleTime: 60_000,
    });
    const device = await savedDeviceId();
    if (!device) return; // the first book ever opened on this phone registers it
    const access = Object.fromEntries(st.chapters.map((c) => [c.chapter_uid, c.access]));
    const at = st.chapters.find((c) => c.chapter_uid === st.position?.chapter_uid)?.ord ?? null;
    await new BookFiles(bookId, st.revision.id, st.owns_book || st.is_author).prefetch(device, at, access);
  } catch {
    warmed.delete(bookId); // opening the book fetches everything itself
  }
}

// ─── Read was tapped ─────────────────────────────────────────────────────────
/** Openings started by a tap, until the reader picks them up. */
const tapped = new Map<string, { at: number; files: BookFiles }>();
const TAP_MS = 10_000;

/**
 * Call as Read is tapped: asks for the links and keys while the reader screen is still coming up.
 * This is an opening like any other (it may register the phone and records the licence), so never
 * call it ahead of a tap; `useWarmBooks` is for that.
 */
export function startOpening(qc: QueryClient, bookId: string) {
  const st = qc.getQueryData<ReaderState>(readerKey(bookId));
  if (!st || !onlineManager.isOnline()) return; // the reader asks for everything itself
  const files = new BookFiles(bookId, st.revision.id, st.owns_book || st.is_author);
  const at = st.position?.chapter_uid ?? st.chapters[0]?.chapter_uid;
  files.open(at ? [at] : []);
  tapped.set(bookId, { at: Date.now(), files });
}

/** The opening a tap started, once. */
export function takeOpening(bookId: string, revisionId: string): BookFiles | null {
  const t = tapped.get(bookId);
  tapped.delete(bookId);
  return t && t.files.revisionId === revisionId && Date.now() - t.at < TAP_MS ? t.files : null;
}

/** Fetch these books' first files a moment after the screen settles, one book at a time. */
export function useWarmBooks(ids: (string | null | undefined)[]) {
  const qc = useQueryClient();
  const key = ids.filter(Boolean).join(',');
  useEffect(() => {
    if (!key) return;
    let live = true;
    const t = setTimeout(async () => {
      for (const id of key.split(',')) if (live) await warmBook(qc, id);
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [qc, key]);
}
