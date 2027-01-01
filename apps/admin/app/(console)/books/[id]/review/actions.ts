'use server';

import { revalidatePath } from 'next/cache';
import type { ReviewChapter } from '@arpedia/convert';
import { api } from '@/lib/api';
import { serverSupabase } from '@/lib/supabase/server';
import type { Details } from './edit';

/** Opening Quick review puts the book on this staff member (unless someone else is active on it). */
export async function claimReview(revisionId: string) {
  const supabase = await serverSupabase();
  const { data, error } = await supabase.rpc('claim_revision', { p_rev: revisionId, p_screen: 'review' });
  if (error) return { ok: false as const };
  return { ok: true as const, mine: !!(data as { mine?: boolean } | null)?.mine };
}

/** Approve and publish, now or scheduled (rules 37–38). */
export async function publish(
  revisionId: string,
  scheduleAt: string | null,
  notifyFollowers: boolean,
): Promise<{ ok: true; status: string } | { ok: false; error: string }> {
  const supabase = await serverSupabase();
  const { data, error } = await supabase.rpc('publish_revision', {
    p_rev: revisionId,
    p_notify_followers: notifyFollowers,
    ...(scheduleAt ? { p_schedule_at: scheduleAt } : {}),
  });
  if (error) {
    const m = error.message;
    if (m.includes('own book')) return { ok: false, error: "You can't publish a book you wrote or uploaded." };
    if (m.includes('blocking')) return { ok: false, error: 'A flag blocks publishing. Send it back or fix it first.' };
    if (m.includes('not ready')) return { ok: false, error: 'This book is no longer waiting for review.' };
    if (m.includes('sealed') || m.includes('preview cut') || m.includes('prices'))
      return { ok: false, error: "The book file isn't ready to publish yet. Try again in a minute." };
    if (error.code === '42501') return { ok: false, error: 'Only publishers can approve books.' };
    return { ok: false, error: "Couldn't publish. Try again." };
  }
  revalidatePath('/books');
  return { ok: true, status: (data as { status?: string } | null)?.status ?? 'live' };
}

/** Reject (rule 39): terminal, for rights or policy only; the reason is what the author is told. */
export async function reject(revisionId: string, reason: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await serverSupabase();
  const { error } = await supabase.rpc('reject_revision', { p_rev: revisionId, p_reason: reason });
  if (error) {
    if (error.message.includes('reason required')) return { ok: false, error: 'Write the reason the author will see.' };
    if (error.message.includes('cannot reject')) return { ok: false, error: 'This book is no longer waiting for review.' };
    if (error.code === '42501') return { ok: false, error: 'Only publishers can reject books.' };
    return { ok: false, error: "Couldn't reject. Try again." };
  }
  revalidatePath('/books');
  return { ok: true };
}


/**
 * Save staff changes to a book in review (rule 35a). The Worker checks the book again and packs it; it
 * can't be approved until that is done. `chapters` is null when only the details changed, and `meta`
 * holds only the details that changed.
 */
export async function saveReview(
  revisionId: string,
  expectedVersion: number,
  chapters: ReviewChapter[] | null,
  meta: Partial<Details>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await api('/v1/books/review/save', {
    revision_id: revisionId,
    expected_version: expectedVersion,
    ...(chapters ? { chapters } : {}),
    meta,
  });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Back to the text and details the author sent; the cover stays. */
export async function restoreAuthorVersion(
  revisionId: string,
  expectedVersion: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await api('/v1/books/review/save', { revision_id: revisionId, expected_version: expectedVersion, restore: true });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Whether the last save is packed, so the page can offer Approve again. Null when it can't be told. */
export async function isPacked(revisionId: string): Promise<boolean | null> {
  const supabase = await serverSupabase();
  const { data } = await supabase
    .from('book_revisions')
    .select('status, generation, sealed_generation')
    .eq('id', revisionId)
    .maybeSingle();
  return data ? data.status !== 'ready_for_review' || data.generation === data.sealed_generation : null;
}

/** A short-lived link to the file exactly as it was uploaded. */
export async function originalFile(revisionId: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const r = await api<{ url: string }>('/v1/books/source-url', { revision_id: revisionId });
  return r.ok ? { ok: true, url: r.data.url } : { ok: false, error: 'The original file could not be opened. Try again.' };
}
