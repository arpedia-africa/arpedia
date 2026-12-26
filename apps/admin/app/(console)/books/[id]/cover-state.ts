import { cache } from 'react';
import { serverSupabase } from '@/lib/supabase/server';
import { hasCover } from '../cover-src';
import { OPEN, coverTarget } from './cover-target';

/**
 * A book's covers: the one to show (what readers see, else the newest revision's), and where a new
 * one would go. Cached per request: the header and the Details tab both read it.
 */
export const coverState = cache(async (bookId: string) => {
  const supabase = await serverSupabase();
  const [{ data: book }, { data: revs }] = await Promise.all([
    supabase.from('books').select('status, current_revision_id, is_classic').eq('id', bookId).maybeSingle(),
    supabase
      .from('book_revisions')
      .select('id, revision_no, status, draft_step, base_revision_id, created_at, cover_key, cover_sha256')
      .eq('book_id', bookId)
      .order('revision_no', { ascending: false }),
  ]);
  const all = revs ?? [];
  const open = all.find(r => OPEN.includes(r.status));
  const shown = all.find(r => r.id === book?.current_revision_id) ?? open ?? all[0] ?? null;
  const target = coverTarget(book?.status ?? '', open);
  const replaces = target.kind === 'set' ? open : shown;
  /** The number a new revision would get. */
  const nextNo = (all[0]?.revision_no ?? 0) + 1;
  return { classic: !!book?.is_classic, shown, open, target, replaces, nextNo, label: hasCover(replaces) ? 'Replace cover' : 'Add cover' };
});
