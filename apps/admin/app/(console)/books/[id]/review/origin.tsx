import Link from 'next/link';
import { namesSomeoneElse, type FileDetails } from '@arpedia/convert';
import { FILE_TYPE, clock, date, dayMonth } from '../../shared';
import { Download } from './client';

/** `admin_book_origin` (flow 12 rule 35b). */
export interface Origin {
  uploader: string | null;
  by_author: boolean;
  author: string | null;
  pen_name: string | null;
  legal_name: string | null;
  author_since: string | null;
  live_books: number;
  uploaded_at: string | null;
  submitted_at: string | null;
  chapters_confirmed_at: string | null;
  source_type: string | null;
  file_bytes: number | null;
  sha256: string | null;
  file_details: FileDetails | null;
  rights: { kind: 'book' | 'staff' | 'agreement'; at: string; by?: string | null } | null;
  same_file: { revision_id: string; title: string; author: string | null; status: string }[];
  same_text: { revision_id: string; title: string; pct: number; status: string; author: string | null; since: string | null }[];
  history: { kind: string; at: string; who: string | null; note: string | null; n: number }[];
}

/** From this share of matching text, the panel warns before the decision. */
const WARN_PCT = 10;
const when = (at: string) => `${date(at)}, ${clock(at)}`;
const size = (b: number) => (b < 100_000 ? `${Math.max(1, Math.round(b / 1000))} KB` : `${(b / 1_000_000).toFixed(1)} MB`);

const EVENTS: Record<string, (e: Origin['history'][number]) => { text: string; cls: string }> = {
  sent: () => ({ text: 'Sent for review', cls: ' org' }),
  sent_again: e => ({ text: `Sent again, version ${e.n}`, cls: ' org' }),
  published: e => ({ text: `Version ${e.n} published`, cls: ' ok' }),
  sent_back: e => ({ text: `Sent back${e.note ? `: ${e.note}` : ''}`, cls: ' err' }),
  review_edit: e => ({ text: `${e.n} change${e.n === 1 ? '' : 's'} by staff`, cls: '' }),
  review_restore: () => ({ text: 'Staff went back to the author’s version', cls: '' }),
};

const Row = ({ k, children }: { k: string; children: React.ReactNode }) => (
  <>
    <dt>{k}</dt>
    <dd>{children}</dd>
  </>
);

/** Where this book came from: who sent it, what the file says, rights, matching text and history. */
export function OriginPanel({
  revisionId,
  origin: o,
  classic,
  originalAuthor,
}: {
  revisionId: string;
  origin: Origin;
  classic: boolean;
  originalAuthor: string | null;
}) {
  const f = o.file_details?.unreadable ? null : o.file_details;
  const people = [o.author, o.pen_name, o.legal_name, originalAuthor];
  const otherAuthor = namesSomeoneElse(f?.author, people);
  const otherSaver = !classic && namesSomeoneElse(f?.saved_by, [...people, o.uploader]);
  const match = o.same_text.find(m => m.pct >= WARN_PCT);
  const reasons = [
    otherAuthor && 'the file names a different author',
    o.same_file.length > 0 && `the same file was uploaded for “${o.same_file[0]!.title}”`,
    match && `${match.pct}% of the text matches another book on Arpedia`,
  ].filter((r): r is string => !!r);
  const list = reasons.length > 1 ? `${reasons.slice(0, -1).join(', ')} and ${reasons.at(-1)}` : (reasons[0] ?? '');
  const author = o.author ?? 'The author';
  const flag = (name: string, other: boolean) =>
    other ? (
      <span className="warn-t">
        <b>{name}</b>, not {classic ? 'the author given' : 'the author’s name'}
      </span>
    ) : (
      name
    );
  const since = (m: Origin['same_text'][number]) =>
    m.status === 'live' && m.since ? `live since ${date(m.since)}` : m.status === 'live' ? 'live' : 'not live';

  return (
    <>
      {list && (
        <div className="note warn">
          <span className="grow">
            <b>Check who owns this book before you approve it</b>
            <span>{`${list[0]!.toUpperCase()}${list.slice(1)}.`}</span>
          </span>
        </div>
      )}
      <div className="panel">
        <div className="panel__head">
          <h2>Where this book came from</h2>
        </div>
        <div className="panel__body">
          <div className="ct-origin">
            <div className="stack s16">
              <dl className="kv">
                <Row k="Uploaded by">
                  {o.by_author ? `${author}, the author` : `${o.uploader ?? 'Staff'}, for ${classic ? 'Arpedia Classics' : author}`}
                </Row>
                {classic && originalAuthor && <Row k="Original author">{originalAuthor}</Row>}
                {!classic && o.pen_name && o.pen_name !== o.author && <Row k="Pen name">{o.pen_name}</Row>}
                {!classic && (
                  <Row k="Author since">
                    {`${o.author_since ? date(o.author_since) : 'Not an approved author yet'}, ${o.live_books} book${o.live_books === 1 ? '' : 's'} live`}
                  </Row>
                )}
                {o.uploaded_at && <Row k="Uploaded">{when(o.uploaded_at)}</Row>}
                {o.submitted_at && <Row k="Sent for review">{when(o.submitted_at)}</Row>}
                {o.chapters_confirmed_at && <Row k="Chapters confirmed">{when(o.chapters_confirmed_at)}</Row>}
              </dl>
              <hr className="hr" />
              <dl className="kv">
                <Row k="File">
                  {[FILE_TYPE[o.source_type ?? ''] ?? 'Unknown type', o.file_bytes ? size(o.file_bytes) : null].filter(Boolean).join(', ')}
                </Row>
                {f ? (
                  <>
                    <Row k="Author named in file">{f.author ? flag(f.author, otherAuthor) : 'None'}</Row>
                    <Row k="Title in file">{f.title ?? 'None'}</Row>
                    {f.publisher && <Row k="Publisher in file">{f.publisher}</Row>}
                    {(f.saved_by || f.saved_at) && (
                      <Row k={f.saved_by ? 'Last saved by' : 'Last saved'}>
                        {f.saved_by && flag(f.saved_by, otherSaver)}
                        {f.saved_by && f.saved_at ? ', ' : ''}
                        {f.saved_at && date(f.saved_at)}
                      </Row>
                    )}
                  </>
                ) : (
                  <Row k="Names in the file">
                    {o.source_type === 'pdf' ? 'Not read from PDF files' : 'Could not be read'}
                  </Row>
                )}
                {o.sha256 && (
                  <Row k="File fingerprint">
                    <span className="mono" title={o.sha256}>{`${o.sha256.slice(0, 4)}…${o.sha256.slice(-4)}`}</span>
                  </Row>
                )}
              </dl>
              <div>
                <Download revisionId={revisionId} />
              </div>
            </div>
            <div className="stack s16">
              <div className="stack s4">
                <b>Rights</b>
                <p className="ct-src">
                  {o.rights?.kind === 'book'
                    ? `${author} confirmed they own this book or have permission to publish it, on ${date(o.rights.at)}.`
                    : o.rights?.kind === 'staff'
                      ? `${o.rights.by ?? 'Staff'} confirmed Arpedia may publish this book, on ${date(o.rights.at)}.`
                      : o.rights?.kind === 'agreement'
                        ? `No confirmation is saved for this book. ${author} accepted the author agreement on ${date(o.rights.at)}.`
                        : 'No confirmation is saved for this book.'}
                </p>
              </div>
              <div className="stack s4">
                <b>Same text on Arpedia</b>
                {o.same_file.map(m => (
                  <p className="ct-src" key={m.revision_id}>
                    The same file was uploaded for <b>{m.title}</b>
                    {m.author ? ` by ${m.author}` : ''}.
                  </p>
                ))}
                {o.same_text.map(m => (
                  <div className="stack s4" key={m.revision_id}>
                    <p className="ct-src">
                      {`${m.pct}% matches `}
                      <b>{m.title}</b>
                      {`${m.author ? ` by ${m.author}` : ''}, ${since(m)}.`}
                    </p>
                    <div>
                      <Link className="btn btn-g sm" href={`/books/${revisionId}/match/${m.revision_id}`} target="_blank">
                        Compare the two
                      </Link>
                    </div>
                  </div>
                ))}
                {!o.same_file.length && !o.same_text.length && (
                  <p className="ct-src">No matching text in other authors’ books.</p>
                )}
                <p className="hint">This looks inside Arpedia only. It can’t find copies from outside.</p>
              </div>
              <div className="stack s8">
                <b>History</b>
                <div className="tl">
                  {o.history.map((e, i) => {
                    const shown = EVENTS[e.kind]?.(e);
                    return (
                      shown && (
                        <div className={`tl__i${shown.cls}`} key={i}>
                          <span>{shown.text}</span>
                          <small>{[dayMonth(e.at), e.who].filter(Boolean).join(', ')}</small>
                        </div>
                      )
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
