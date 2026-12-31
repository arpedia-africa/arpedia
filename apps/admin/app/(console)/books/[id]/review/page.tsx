import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Icon } from '@/components/icon';
import { serverSupabase } from '@/lib/supabase/server';
import { BookCover } from '../../cover';
import { hasCover } from '../../cover-src';
import { FILE_TYPE, clock, date, dayMonth as day, queuePosition, waited } from '../../shared';
import { previewAccess, previewBook, spotStarts, type SpotStart } from '@arpedia/convert';
import type { ChapterAccess } from '@arpedia/core';
import { api } from '@/lib/api';
import type { SpotBook } from '@/lib/reader-host';
import { loadImages, loadWorkCopy, type Work } from '../../work';
import { Claim } from './client';
import { toAuthorCopy, toChapters } from './copy';
import { ReviewDesk } from './desk';
import type { Details } from './edit';
import { OriginPanel, type Origin } from './origin';
import { SpotBookProvider, SpotReader } from './reader';

const n0 = (n: number) => n.toLocaleString('en-NG');
const WORDS_PER_PAGE = 250;
const LANGUAGE: Record<string, string> = { en: 'English', pcm: 'Nigerian Pidgin', yo: 'Yoruba', ig: 'Igbo', ha: 'Hausa' };

/** The eight automated checks in plain names (rule 35), each with the flag kinds that fail it. */
const CHECKS: { name: string; keys: string[] }[] = [
  { name: 'Formatting', keys: ['chapter_title', 'repeated_text', 'image_too_large', 'copyright_missing'] },
  {
    name: 'Chapters',
    keys: ['toc_mismatch', 'chapter_detection_failed', 'low_structure_confidence', 'pdf_source', 'too_short'],
  },
  { name: 'Cover', keys: ['cover_too_small', 'cover_aspect'] },
  { name: 'Preview cut', keys: [] },
  { name: 'Paragraph links', keys: [] },
  { name: 'File check', keys: ['file_check_error'] },
  { name: 'Plagiarism', keys: ['plagiarism_high', 'plagiarism_medium'] },
  { name: 'Content policy', keys: ['policy_hit', 'policy_borderline'] },
];

interface Page {
  chapter: string;
  label: string;
  title: string;
  paras: string[];
  page: number;
  state: string;
  cut?: string;
  /** Where the real reader opens this page. */
  para_id: string | null;
}

type Chapter = { chapter_uid: string; ord: number; kind: string; title: string; words_before: number };

/** The first readable paragraphs of a working-copy chapter, from `from` (block index). */
function paras(work: Work, ci: number, from = 0, count = 2) {
  return (work.chapters[ci]?.blocks ?? [])
    .slice(from)
    .filter(b => !b.sceneBreak && !b.images?.some(m => m.alone) && !/^<h[1-6]/i.test(b.html) && b.text.trim())
    .slice(0, count)
    .map(b => b.text);
}

/** First page, a middle page and the page at the preview cut, as readers see them (rule 35). */
function spotPages(
  work: Work | null,
  spot: { first: SpotStart; middle: SpotStart; cut: SpotStart } | null,
  chapters: Chapter[],
  cut: { percent: number | null },
): Page[] | null {
  if (!work || !spot || !chapters.length) return null;
  const numbered = chapters.filter(c => c.kind === 'chapter');
  const of = (s: SpotStart) => chapters.find(c => c.chapter_uid === work.anchors.uids[s.ord]) ?? chapters[0]!;
  const label = (c: Chapter) => (numbered.includes(c) ? `Chapter ${numbered.indexOf(c) + 1}` : c.title);
  const block = (s: SpotStart) => Math.max(0, (work.anchors.ids[s.ord] ?? []).indexOf(s.para_id));
  const pageOf = (words: number) => Math.floor(words / WORDS_PER_PAGE) + 1;
  const [first, middle, cutCh] = [of(spot.first), of(spot.middle), of(spot.cut)];
  const bi = block(spot.cut);
  const before = (work.chapters[spot.cut.ord]?.blocks ?? [])
    .slice(0, bi + 1)
    .filter(b => !b.sceneBreak && !b.images?.some(m => m.alone) && !/^<h[1-6]/i.test(b.html) && b.text.trim())
    .slice(-2)
    .map(b => b.text);
  const pct = (cut.percent ?? 0).toLocaleString('en-NG', { maximumFractionDigits: 1 });
  const endsChapter = bi >= (work.chapters[spot.cut.ord]?.blocks.length ?? 1) - 1;
  const where = endsChapter ? `the end of ${label(cutCh).toLowerCase()}` : label(cutCh).toLowerCase();
  return [
    { chapter: label(first), label: 'First page', title: first.title, paras: paras(work, spot.first.ord, block(spot.first)), page: pageOf(spot.first.words_before), state: 'Free preview', para_id: spot.first.para_id },
    { chapter: label(middle), label: 'Middle page', title: middle.title, paras: paras(work, spot.middle.ord, block(spot.middle)), page: pageOf(spot.middle.words_before), state: 'Unlocked', para_id: spot.middle.para_id },
    {
      chapter: label(cutCh),
      label: 'Preview cut',
      title: cutCh.title,
      paras: before,
      page: pageOf(spot.cut.words_before),
      state: 'Preview ends',
      cut: `Free preview ends here, at ${where} (${pct}%)`,
      para_id: spot.cut.para_id,
    },
  ];
}

/** Content notes as a list; older uploads kept one string. */
const notesOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',').map(n => n.trim()).filter(Boolean) : [];

/** The names saved inside the file, read by the api Worker the first time a book is opened here. */
const readFile = async (revisionId: string) => {
  const r = await api<{ details: Origin['file_details'] }>('/v1/books/review/file-details', { revision_id: revisionId });
  return r.ok ? r.data.details : null;
};

/**
 * Review (s-book-preview): the system has checked everything; staff spot-check it, see where it came
 * from and may arrange and edit it before they decide (rules 35 to 35c). The Approve, Reject and Send
 * back windows draw this page behind them, without `searchParams`.
 */
export default async function ReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ tab?: string; c?: string }>;
}) {
  const { id } = await params;
  const { tab, c: chapterNo } = (await searchParams) ?? {};
  const supabase = await serverSupabase();
  const [{ data: rev }, { data: flags }, { data: chapters }, anchors, queue, { data: origin }, { data: fixes }, { data: genreRows }] = await Promise.all([
    supabase
      .from('book_revisions')
      .select(
        `id, status, source_type, words, pages, price_credits, readiness, routed_at, chapters_confirmed_at,
         preview_percent, preview_cut_para_id, preview_cut_chapter_uid, base_revision_id, meta, assigned_to, screening,
         cover_key, cover_sha256, generation, sealed_generation, last_activity_at, language, age_rating, content_notes,
         assignee:profiles!book_revisions_assigned_to_fkey(full_name),
         book:books!book_revisions_book_id_fkey(id, title, subtitle, description, genres, is_free, is_classic, original_author,
           author:profiles!books_author_id_fkey(full_name))`,
      )
      .eq('id', id)
      .maybeSingle(),
    supabase.from('book_flags').select('check_key, message, blocking').eq('revision_id', id).eq('status', 'open'),
    supabase
      .from('chapters')
      .select('chapter_uid, ord, kind, title, words_before')
      .eq('revision_id', id)
      .order('ord'),
    supabase.from('paragraph_anchors').select('para_id', { count: 'exact', head: true }).eq('revision_id', id),
    queuePosition(supabase, id),
    supabase.rpc('admin_book_origin', { p_rev: id }),
    supabase
      .from('book_fixes')
      .select('id, op, inverse, created_at, staff:profiles!book_fixes_staff_id_fkey(full_name)')
      .eq('revision_id', id)
      .eq('op->>op', 'review_edit')
      .is('undone_at', null)
      .order('created_at'),
    supabase.from('books').select('genres').in('status', ['live', 'scheduled']).limit(500),
  ]);
  if (!rev) notFound();
  if (rev.status === 'needs_fixes') redirect(`/books/${id}/fix`);
  if (rev.status !== 'ready_for_review') redirect('/books');

  const from = origin as unknown as Origin | null;
  const [copy, fileDetails] = await Promise.all([
    loadWorkCopy(id),
    from && !from.file_details && from.source_type !== 'pdf' ? readFile(id) : (from?.file_details ?? null),
  ]);
  const work = copy?.work ?? null;
  const open = flags ?? [];
  const title = rev.book?.title ?? '';
  const meta = (rev.meta ?? {}) as Record<string, unknown>;
  const said = (k: string) => (typeof meta[k] === 'string' ? (meta[k] as string) : undefined);
  const classic = !!rev.book?.is_classic;
  const free = classic || !!rev.book?.is_free;
  // A classic shows who wrote it; its new name arrives with the revision.
  const author = (classic && (said('original_author') || rev.book?.original_author)) || (rev.book?.author?.full_name ?? '');
  const chs = (chapters ?? []) as Chapter[];
  const numbered = chs.filter(c => c.kind === 'chapter').length;
  const cutCh = chs.find(c => c.chapter_uid === rev.preview_cut_chapter_uid);
  const cutNo = cutCh ? chs.filter(c => c.kind === 'chapter').indexOf(cutCh) + 1 : 0;
  const pct = (rev.preview_percent ?? 0).toLocaleString('en-NG', { maximumFractionDigits: 1 });
  const links = anchors.count ?? 0;
  // How the plagiarism and content-policy adapters went (rule 25): skipped checks never block.
  const screening = (rev.screening ?? {}) as Partial<Record<'plagiarism' | 'policy', { status?: string; reason?: string }>>;
  const skipped = (k: 'plagiarism' | 'policy') => {
    const r = screening[k];
    if (r?.status !== 'skipped') return null;
    return r.reason === 'not_configured' ? 'skipped: no provider set up yet' : 'skipped: the provider did not answer';
  };

  const results = CHECKS.map(c => {
    const hit = open.filter(f => c.keys.includes(f.check_key));
    let detail: string;
    if (hit.length) detail = hit.map(f => f.message).join(' ');
    else if (c.name === 'Formatting') detail = 'headings, scene breaks and quotes render correctly';
    else if (c.name === 'Chapters')
      detail = rev.chapters_confirmed_at
        ? `${numbered} found, confirmed ${classic ? 'here' : 'by the author'} on ${day(rev.chapters_confirmed_at)}`
        : `${numbered} found`;
    else if (c.name === 'Cover') detail = 'readable as a thumbnail';
    else if (c.name === 'Preview cut')
      detail = rev.preview_cut_para_id ? `in chapter ${cutNo} (${pct}%), at a paragraph end` : 'not set yet';
    else if (c.name === 'Paragraph links')
      detail = links ? `${n0(links)} set, so highlights and discussions survive updates` : 'not set yet';
    else if (c.name === 'File check') detail = 'opens correctly on every device';
    // The plagiarism and policy adapters may skip without blocking (Q39/Q52): say so.
    else if (c.name === 'Plagiarism') detail = skipped('plagiarism') ?? 'no close match flagged';
    else if (c.name === 'Content policy') detail = skipped('policy') ?? 'nothing flagged';
    else detail = 'nothing flagged';
    const ok = !hit.length && !(c.name === 'Preview cut' && !rev.preview_cut_para_id) && !(c.name === 'Paragraph links' && !links);
    return { ...c, ok, detail };
  });
  const passed = results.filter(r => r.ok).length;
  const spot = work ? spotStarts(work) : null;
  const pages = spotPages(work, spot, chs, { percent: rev.preview_percent });
  // The same pages in the app's reader (rule 19): only the three chapters shown are sent.
  const preview =
    copy && spot
      ? previewBook(copy.work, {
          bookId: rev.book?.id ?? id,
          revisionId: id,
          title,
          chapters: [spot.first.ord, spot.middle.ord, spot.cut.ord],
        })
      : null;
  const book: SpotBook | null =
    copy && preview
      ? {
          manifest: preview.manifest,
          files: preview.files,
          freeFiles: preview.freeFiles,
          images: await loadImages(copy.imagesUrl, preview.images),
        }
      : null;
  const access: Record<'open' | 'cut', Record<string, ChapterAccess>> | null = preview
    ? { open: previewAccess(preview.manifest, 'open'), cut: previewAccess(preview.manifest, 'cut') }
    : null;
  const naira = (rev.price_credits ?? 0) * 3;

  // What the author sent: the copy from before the first staff change that still counts.
  const edits = fixes ?? [];
  const first = (edits[0]?.inverse as { restore_version?: number } | undefined)?.restore_version;
  const sent = copy && first !== undefined ? await copy.earlier(first) : work;
  const genres = rev.book?.genres ?? [];
  const details: Details = {
    title: said('title') ?? title,
    subtitle: said('subtitle') ?? rev.book?.subtitle ?? '',
    description: said('description') ?? rev.book?.description ?? '',
    genres: Array.isArray(meta.genres) ? (meta.genres as string[]) : genres,
    age: said('age') ?? rev.age_rating ?? '',
    content_notes: notesOf(meta.content_notes ?? rev.content_notes),
    ...(classic ? { original_author: said('original_author') ?? rev.book?.original_author ?? '' } : {}),
  };
  const language = said('language') ?? rev.language;

  return (
    <section className="screen enter">
      <Claim revisionId={id} unassigned={!rev.assigned_to} />
      <div className="ph">
        <div className="crumbs">
          <Link href="/books">Books</Link>
          <Icon name="chev" size="s" />
          <span>Review</span>
        </div>
        <div className="ph__row">
          <BookCover bookId={rev.book?.id ?? id} cover={rev} size="x56" title={title} />
          <div className="ph__title">
            <h1>{title}</h1>
            <div className="ph__meta">
              <span>{author}</span>
              <span>{FILE_TYPE[rev.source_type ?? ''] ?? ''}</span>
              <span>{`Readiness ${rev.readiness ?? 0}%`}</span>
              <span>{`Waiting ${waited(rev.routed_at)}`}</span>
              {rev.assignee?.full_name && <span>{`On it: ${rev.assignee.full_name}`}</span>}
            </div>
          </div>
        </div>
      </div>
      <ReviewDesk
        key={copy?.version ?? 'none'}
        revisionId={id}
        bookId={rev.book?.id ?? id}
        version={copy?.version ?? 0}
        packing={rev.generation !== rev.sealed_generation}
        packingSince={rev.last_activity_at}
        blocked={open.some(f => f.blocking)}
        update={!!rev.base_revision_id}
        classic={classic}
        hasCover={hasCover(rev)}
        chapters={copy ? toChapters(copy.work, copy.imagesUrl) : null}
        author={copy && sent ? toAuthorCopy(sent, copy.work, copy.imagesUrl) : null}
        details={details}
        genres={[...new Set([...(genreRows ?? []).flatMap(b => b.genres ?? []), ...details.genres])].sort()}
        facts={[
          [
            'Length',
            `${n0(rev.words ?? 0)} words → ${n0(rev.pages ?? 0)} pages → ${free ? 'Free to read' : `${n0(rev.price_credits ?? 0)} credits (₦${n0(naira)})`}`,
          ],
          ...(language ? ([['Language', LANGUAGE[language] ?? language]] as [string, string][]) : []),
        ]}
        edits={[...edits].reverse().map(f => ({
          id: f.id,
          who: f.staff?.full_name ?? 'Staff',
          when: `${date(f.created_at)}, ${clock(f.created_at)}`,
          changes: ((f.op as { changes?: string[] } | null)?.changes ?? []).map(String),
        }))}
        initialTab={tab}
        initialChapter={Number(chapterNo) || 0}
        queue={queue}
      >
          {from && (
            <OriginPanel
              revisionId={id}
              origin={{ ...from, file_details: fileDetails }}
              classic={classic}
              originalAuthor={classic ? details.original_author || null : null}
            />
          )}
          <details className="fold">
            <summary>
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  background: passed === CHECKS.length ? 'var(--ok)' : 'var(--warn)',
                  flex: '0 0 auto',
                }}
              ></span>
              {passed === CHECKS.length
                ? `All ${CHECKS.length} automated checks passed`
                : `${passed} of ${CHECKS.length} automated checks passed`}{' '}
              <small>{`readiness ${rev.readiness ?? 0}%, ${open.length ? `${open.length} flag${open.length === 1 ? '' : 's'}` : 'no flags'}`}</small>
            </summary>
            <div className="fold__b">
              {results.map(r => (
                <div className="kv-row" key={r.name}>
                  <span>{r.name}</span>
                  <b style={{ textAlign: 'right', fontWeight: 500 }}>{r.detail}</b>
                </div>
              ))}
              <details className="fold">
                <summary>
                  Technical details <small>file build and checker output</small>
                </summary>
                <div className="fold__b">
                  <div className="kv-row">
                    <span>Book file</span>
                    <b>EPUB 3</b>
                  </div>
                  <div className="kv-row">
                    <span>File check</span>
                    <b>
                      {open.some(f => f.check_key === 'file_check_error')
                        ? `${open.filter(f => f.check_key === 'file_check_error').length} errors`
                        : '0 errors'}
                    </b>
                  </div>
                  <div className="kv-row">
                    <span>Paragraph anchors</span>
                    <b>{links ? `${n0(links)} generated, all unique` : 'none yet'}</b>
                  </div>
                </div>
              </details>
            </div>
          </details>
          <div className="panel">
            <div className="panel__head">
              <h2>Spot-check on a phone</h2>
              <span className="sub">This is what readers see</span>
            </div>
            <div className="panel__body">
              {!pages ? (
                <div className="empty" style={{ padding: '48px 16px' }}>
                  <b>The pages could not be loaded</b>
                  <span>Check your connection and reload. The checks above still apply.</span>
                </div>
              ) : (
                <SpotBookProvider book={book}>
                <div className="ct-phones">
                  {pages.map(p => (
                    <div className="ct-pwrap" key={p.label}>
                      <div className="phone">
                        <div className="phone__s">
                          <div className="ct-rbar">
                            <span>{title}</span>
                            <span>{p.chapter}</span>
                          </div>
                          <SpotReader
                            paraId={access ? p.para_id : null}
                            access={access ? (p.cut ? access.cut : access.open) : {}}
                            note={p.cut ? <div className="ct-cut">{p.cut}</div> : undefined}
                          >
                            <h4>{p.title}</h4>
                            {p.paras.map((t, i) => (
                              <p key={i}>{t}</p>
                            ))}
                          </SpotReader>
                          <div className="ct-rfoot">
                            <div className="meter">
                              <i></i>
                            </div>
                            <div className="row between">
                              <span>{`Page ${p.page} of ${rev.pages ?? 0}`}</span>
                              <span>{p.state}</span>
                            </div>
                          </div>
                        </div>
                      </div>
                      <b>{p.label}</b>
                      <small>{p.label === 'Preview cut' ? (p.cut?.includes('end of') ? 'End of a chapter, not mid-scene' : 'At a paragraph end') : p.chapter}</small>
                    </div>
                  ))}
                  <div className="ct-pwrap">
                    <div className="phone">
                      <div className="phone__s">
                        <div className="ct-rbar">
                          <span>Book page</span>
                          <span>{free ? 'Free to read' : `${n0(rev.price_credits ?? 0)} credits · or pay as you read`}</span>
                        </div>
                        <div className="ct-reader" style={{ alignItems: 'center', justifyContent: 'center' }}>
                          <BookCover bookId={rev.book?.id ?? id} cover={rev} size="x160" title={title} author={author} />
                        </div>
                      </div>
                    </div>
                    <b>Cover on phone</b>
                    <small>
                      {!hasCover(rev) ? 'No cover yet' : results[2]!.ok ? 'Readable as a thumbnail' : 'Flagged: check it'}
                    </small>
                  </div>
                </div>
                </SpotBookProvider>
              )}
            </div>
          </div>
      </ReviewDesk>
    </section>
  );
}
