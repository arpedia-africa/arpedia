// Books open at once because the first files are already on the phone (flow 04 rule 2): the book page
// and Continue reading ask for them early. Never registers a phone, uses a download slot or counts
// a read; the keys still come only when the reader opens the book.
import { useEffect } from 'react';
import { onlineManager, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { BookFiles } from './bookfiles';
import { savedDeviceId } from './crypto';
import { fetchReaderState, readerKey } from './state';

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
