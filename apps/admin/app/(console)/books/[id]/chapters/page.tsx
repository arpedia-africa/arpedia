import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { OutlineChapter } from '@arpedia/core';
import { serverSupabase } from '@/lib/supabase/server';
import { BookCover } from '../../cover';
import { FILE_TYPE, reviewHref } from '../../shared';
import { loadWorkCopy } from '../../work';
import { OPEN } from '../cover-target';
import { ArrangeChapters, Refresh } from './client';
import { ChaptersHead } from './head';

/**
 * Chapters (flow 12): arrange a book's chapters before it goes to review. For a Publisher's own upload
 * this is the step after the file is checked; for a live book, saving makes the next revision. `id` is
 * a book or a revision.
 */
export default async function ChaptersPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ sent?: string }>;
}) {
  const { id } = await params;
  const { sent } = await searchParams;
  const supabase = await serverSupabase();
  const { data: asRev } = await supabase.from('book_revisions').select('book_id').eq('id', id).maybeSingle();
  const bookId = asRev?.book_id ?? id;
  const [{ data: book }, { data: revs }] = await Promise.all([
    supabase
      .from('books')
      .select(
        'id, title, status, author_id, is_classic, original_author, current_revision_id, author:profiles!books_author_id_fkey(full_name)',
      )
      .eq('id', bookId)
      .maybeSingle(),
    supabase
      .from('book_revisions')
      .select(
        'id, revision_no, status, draft_step, source_type, uploaded_by, base_revision_id, cover_key, cover_sha256',
      )
      .eq('book_id', bookId)
      .order('revision_no', { ascending: false }),
  ]);
  if (!book || !revs?.length) notFound();

  const open = revs.find(r => OPEN.includes(r.status));
  const live = revs.find(r => r.id === book.current_revision_id);
  // Checked and priced again: the next step is review.
  if (open && (open.status === 'ready_for_review' || open.status === 'needs_fixes')) redirect(reviewHref(open));
  const rev = open ?? (book.status === 'live' ? live : undefined);
  if (!rev) redirect(`/books/${bookId}`);

  const author = book.original_author ?? book.author?.full_name ?? '';
  const first = book.author?.full_name?.split(' ')[0] || 'The author';
  const cover = <BookCover bookId={bookId} cover={rev} size="x56" title={book.title} />;
  const meta = [author, FILE_TYPE[rev.source_type ?? ''] ?? ''].filter(Boolean);
  const wait = (title: string, text: string, opts: { refresh?: boolean; href: string; label: string }) => (
    <section className="screen enter">
      {opts.refresh && <Refresh />}
      <ChaptersHead bookId={bookId} title={book.title} meta={meta} cover={cover} />
      <div className="page">
        <div className="panel">
          <div className="empty" role="status">
            <b>{title}</b>
            <span>{text}</span>
            <Link className="btn btn-g sm" href={opts.href}>
              {opts.label}
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
  const processing = { href: '/books/processing', label: 'See Processing' };

  if (open?.status === 'processing')
    return sent
      ? wait('Getting the book ready', 'The chapters are saved. The book opens in review in about a minute.', {
          refresh: true,
          ...processing,
        })
      : wait('Checking the file', 'The chapters show here in 1 to 3 minutes. You can leave this page and come back.', {
          refresh: true,
          ...processing,
        });
  if (open?.status === 'with_desk')
    return wait(
      'With the desk',
      'This file needs converting at the desk first. The chapters show here once that is done.',
      processing,
    );
  if (open?.status === 'scheduled')
    return wait('Already scheduled', `Revision ${open.revision_no} is approved and goes live on its date. Change the chapters after that.`, {
      href: `/books/${bookId}`,
      label: 'Back to the book',
    });
  const draft = open?.status === 'draft';
  // The author's own draft is theirs to confirm in Studio.
  if (draft && rev.uploaded_by === book.author_id)
    return wait(`With ${first}`, `${first} is still working on revision ${rev.revision_no} in Studio.`, {
      href: `/books/${bookId}`,
      label: 'Back to the book',
    });
  if (draft && rev.draft_step !== 'chapters' && rev.draft_step !== 'preview')
    return wait('The file hasn’t arrived', 'The upload didn’t finish. Upload the book again.', {
      href: book.is_classic ? '/books/new?classic=1' : '/books/new',
      label: 'Upload again',
    });

  const [copy, { data: flags }] = await Promise.all([
    loadWorkCopy(rev.id),
    supabase.from('book_flags').select('id, message, blocking').eq('revision_id', rev.id).eq('status', 'open'),
  ]);
  if (!copy)
    return wait('The chapters could not be loaded', 'Check your connection and reload this page.', {
      href: `/books/${bookId}`,
      label: 'Back to the book',
    });
  const outline: OutlineChapter[] = copy.work.chapters.map((c, i) => ({
    key: copy.work.anchors.uids[i] ?? String(i),
    title: c.title,
    front: !!c.front,
    words: c.words,
    paras: c.blocks.map(b => ({
      text: b.sceneBreak ? '* * *' : b.text.trim() || (b.images?.length ? '[Picture]' : ''),
      words: b.words,
    })),
  }));

  return (
    <ArrangeChapters
      key={rev.id}
      bookId={bookId}
      title={book.title}
      meta={meta}
      cover={cover}
      revisionId={rev.id}
      live={!draft}
      liveNo={live?.revision_no ?? null}
      revisionNo={draft ? rev.revision_no : revs[0]!.revision_no + 1}
      chapters={outline}
      flags={(draft ? (flags ?? []) : []).map(f => ({ id: f.id, message: f.message, blocking: f.blocking }))}
    />
  );
}
