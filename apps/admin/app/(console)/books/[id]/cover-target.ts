/** Where a new cover for a book goes (flow 12 rule 41). */
export type CoverTarget =
  /** The open revision, before review. */
  | { kind: 'set'; revisionId: string; revisionNo: number }
  /** A live book with nothing in the pipeline: a new revision that another Publisher publishes. */
  | { kind: 'revise' }
  | { kind: 'none'; why: string };

export interface OpenRevision {
  id: string;
  revision_no: number;
  status: string;
  draft_step: string | null;
}

export const OPEN = ['draft', 'processing', 'with_desk', 'needs_fixes', 'ready_for_review', 'scheduled'];

/** The same rules as `staff_set_cover` and `staff_revise_book`, which check again. */
export function coverTarget(bookStatus: string, open: OpenRevision | undefined): CoverTarget {
  if (bookStatus === 'taken_down' || bookStatus === 'rejected')
    return { kind: 'none', why: 'This book is closed, so its cover can’t change.' };
  if (open) {
    const no = open.revision_no;
    if (open.status === 'scheduled')
      return { kind: 'none', why: `Revision ${no} is approved and scheduled. Replace the cover once it is live.` };
    if (open.status === 'processing')
      return { kind: 'none', why: `Revision ${no} is being processed. Try again in a few minutes.` };
    if (open.status === 'draft' && open.draft_step !== 'chapters' && open.draft_step !== 'preview')
      return { kind: 'none', why: `The files for revision ${no} haven’t arrived yet. Add the cover after that.` };
    return { kind: 'set', revisionId: open.id, revisionNo: no };
  }
  if (bookStatus === 'live') return { kind: 'revise' };
  if (bookStatus === 'unpublished')
    return { kind: 'none', why: 'Republish the book first, then replace its cover.' };
  return { kind: 'none', why: 'This book is with its author. The cover can change when they send it again.' };
}
