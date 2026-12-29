import { notFound, redirect } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';
import { reviewHref } from '../../shared';
import { coverState } from '../cover-state';
import BookDetailPage from '../page';
import { EditBookModal } from './client';
import { CoverModal } from './cover-modal';

/**
 * Edit details and Replace cover (s-book ⋯ menu, flow 03 admin rule 1, flow 12 rule 41), drawn over
 * the book's Details tab. `?cover=1` opens the cover. For a live book both save a new revision
 * through the api Worker; readers keep the live one until another Publisher publishes it. A cover
 * for a book still in the pipeline goes on its open revision, before review.
 */
export default async function EditBookPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ cover?: string }>;
}) {
  const { id } = await params;
  const { cover } = await searchParams;
  const supabase = await serverSupabase();
  const { data: book } = await supabase
    .from('books')
    .select('id, title, subtitle, description, genres, status, current_revision_id, is_classic, original_author')
    .eq('id', id)
    .maybeSingle();
  if (!book) notFound();

  const state = await coverState(id);
  if (cover) {
    const { target, open, shown } = state;
    if (target.kind === 'none') redirect(`/books/${id}`);
    const revising = target.kind === 'revise';
    const live = book.current_revision_id ? shown : null;
    return (
      <>
        <BookDetailPage params={params} />
        <CoverModal
          bookId={id}
          title={book.title}
          heading={state.label}
          revisionId={revising ? undefined : target.revisionId}
          current={state.replaces}
          about={
            revising
              ? `Saved as revision ${state.nextNo}. Readers keep revision ${shown?.revision_no} until another Publisher publishes it.`
              : live
                ? `Goes on revision ${target.revisionNo}, which is not published yet. Readers keep revision ${live.revision_no} until it is.`
                : 'Readers see it once the book is published.'
          }
          doneHref={
            revising
              ? `/books/${id}/revisions`
              : open && (open.status === 'ready_for_review' || open.status === 'needs_fixes')
                ? reviewHref(open)
                : `/books/${id}`
          }
        />
      </>
    );
  }
  if (book.status !== 'live' || !book.current_revision_id) redirect(`/books/${id}`);

  const [{ data: rev }, { data: genreRows }] = await Promise.all([
    supabase
      .from('book_revisions')
      .select('revision_no, language, age_rating')
      .eq('id', book.current_revision_id)
      .maybeSingle(),
    supabase.from('books').select('genres').in('status', ['live', 'scheduled']).limit(500),
  ]);
  const genres = [...new Set([...(genreRows ?? []).flatMap(b => b.genres ?? []), ...book.genres])].sort();

  return (
    <>
      <BookDetailPage params={params} />
      <EditBookModal
        bookId={id}
        liveNo={rev?.revision_no ?? 1}
        openNo={state.open?.revision_no ?? null}
        genres={genres}
        current={{
          title: book.title,
          subtitle: book.subtitle ?? '',
          description: book.description ?? '',
          genres: book.genres,
          language: rev?.language ?? 'en',
          age: rev?.age_rating ?? 'Everyone',
          ...(book.is_classic ? { original_author: book.original_author ?? '' } : {}),
        }}
      />
    </>
  );
}
