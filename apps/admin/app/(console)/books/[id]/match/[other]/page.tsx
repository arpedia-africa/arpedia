import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { WorkCopy } from '@arpedia/convert';
import { Icon } from '@/components/icon';
import { serverSupabase } from '@/lib/supabase/server';
import { loadWorkCopy } from '../../../work';

const SHOWN = 40;
/** As in `admin_book_origin`: shorter paragraphs match by chance. */
const MIN_WORDS = 8;

const passages = (w: WorkCopy) =>
  w.chapters.flatMap((c, i) =>
    c.blocks.map((b, j) => ({ fp: w.anchors.fps[i]![j]!, text: b.text, words: b.words, chapter: c.title.trim() || 'Untitled chapter' })),
  );

/** Compare the two (flow 12 rule 35b): the paragraphs a book shares with another book on Arpedia. */
export default async function MatchPage({ params }: { params: Promise<{ id: string; other: string }> }) {
  const { id, other } = await params;
  const supabase = await serverSupabase();
  const { data: revs } = await supabase
    .from('book_revisions')
    .select('id, book:books!book_revisions_book_id_fkey(title, author:profiles!books_author_id_fkey(full_name))')
    .in('id', [id, other]);
  const mine = revs?.find(r => r.id === id);
  const theirs = revs?.find(r => r.id === other);
  if (!mine || !theirs || id === other) notFound();
  const [a, b] = await Promise.all([loadWorkCopy(id), loadWorkCopy(other)]);
  const there = new Map(b ? passages(b.work).map(p => [p.fp, p]) : []);
  const same = a ? passages(a.work).filter(p => p.words >= MIN_WORDS && there.has(p.fp)) : [];
  const name = (r: typeof mine) => `${r.book?.title ?? ''}${r.book?.author?.full_name ? ` by ${r.book.author.full_name}` : ''}`;

  return (
    <section className="screen enter">
      <div className="ph">
        <div className="crumbs">
          <Link href="/books">Books</Link>
          <Icon name="chev" size="s" />
          <Link href={`/books/${id}/review`}>Review</Link>
          <Icon name="chev" size="s" />
          <span>Compare the two</span>
        </div>
        <div className="ph__row">
          <div className="ph__title">
            <h1>Matching text</h1>
            <div className="ph__meta">
              <span>{`${same.length.toLocaleString('en-NG')} matching paragraph${same.length === 1 ? '' : 's'}`}</span>
              {same.length > SHOWN && <span>{`First ${SHOWN} shown`}</span>}
            </div>
          </div>
        </div>
      </div>
      <div className="page">
        <div className="panel">
          <div className="panel__body" style={{ paddingTop: 18 }}>
            {!a || !b ? (
              <div className="empty">
                <b>The books could not be loaded</b>
                <span>Check your connection and reload.</span>
              </div>
            ) : !same.length ? (
              <div className="empty">
                <b>No matching paragraphs now</b>
                <span>One of the two books has changed since the match was found.</span>
              </div>
            ) : (
              <div className="ct-match">
                <b style={{ paddingBottom: 12 }}>{name(mine)}</b>
                <b>{name(theirs)}</b>
                {same.slice(0, SHOWN).map((p, i) => {
                  const t = there.get(p.fp)!;
                  return [
                    <p key={`a${i}`}>
                      <small>{p.chapter}</small>
                      {p.text}
                    </p>,
                    <p key={`b${i}`}>
                      <small>{t.chapter}</small>
                      {t.text}
                    </p>,
                  ];
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
