'use server';

import { revalidatePath } from 'next/cache';
import type { ChapterEdit } from '@arpedia/core';
import { api } from '@/lib/api';
import { serverSupabase } from '@/lib/supabase/server';

const plain = (status: number, error: string) => {
  if (status === 403) return 'Only Publishers can change chapters.';
  if (error.includes('not your book')) return 'This book is with its author, who confirms the chapters in Studio.';
  if (error.includes('another revision of this book is open'))
    return 'Another revision of this book is still in the pipeline. Publish or send it back first.';
  if (error.includes('only a live book')) return 'Only a live book can be arranged here.';
  if (error.includes('changed meanwhile')) return 'This book was updated meanwhile. Reload to see the new chapters.';
  if (error.includes('already submitted') || error.includes('not ready to confirm'))
    return 'This book moved on while you were here. Reload to see where it is.';
  if (error.includes('block publishing')) return 'A problem with this book blocks publishing. Fix it before you send it on.';
  return error;
};

/**
 * Save the arranged chapters and send the book on to review. A draft still waiting for its chapters is
 * confirmed; a live book gets a new revision with the changes, and readers keep the live one until it
 * is published. Returns the revision to follow.
 */
export async function saveChapters(
  from: { bookId: string; revisionId: string; live: boolean },
  edits: ChapterEdit[],
): Promise<{ ok: true; revisionId: string } | { ok: false; error: string; revisionId?: string }> {
  let revisionId = from.revisionId;
  if (from.live) {
    const r = await api<{ revision_id: string }>('/v1/books/arrange', {
      book_id: from.bookId,
      base_revision_id: from.revisionId,
      edits,
    });
    if (!r.ok) return { ok: false, error: plain(r.status, r.error) };
    revisionId = r.data.revision_id;
  } else {
    const r = await api('/v1/books/confirm', { revision_id: revisionId, edits });
    if (!r.ok) return { ok: false, error: plain(r.status, r.error) };
  }
  const sent = await api('/v1/books/submit', { revision_id: revisionId });
  revalidatePath('/books', 'layout');
  // The chapters are saved by now; the page opens them again as a draft to send once more.
  if (!sent.ok) return { ok: false, error: `The chapters are saved, but the book wasn't sent on. ${plain(sent.status, sent.error)}`, revisionId };
  return { ok: true, revisionId };
}

/** Drop saved chapter changes of a live book that were never sent on; readers' book stays as it is. */
export async function discardChapters(
  bookId: string,
  revisionId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await serverSupabase();
  const { error } = await supabase.rpc('discard_arrangement', { p_rev: revisionId });
  if (error)
    return {
      ok: false,
      error: error.message.includes('already sent')
        ? 'This book moved on while you were here. Reload to see where it is.'
        : 'The changes could not be discarded. Try again.',
    };
  revalidatePath('/books', 'layout');
  return { ok: true };
}
