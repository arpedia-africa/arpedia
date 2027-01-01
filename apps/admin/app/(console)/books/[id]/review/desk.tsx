'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from 'react';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';
import { AGES } from '../../new/client';
import { isPacked, restoreAuthorVersion, saveReview } from './actions';
import {
  change,
  compareChapter,
  detailChanges,
  detailText,
  joinChapter,
  moveChapter,
  newDesk,
  removeChapter,
  sameAsAuthor,
  splitChapter,
  toSend,
  undo,
  wordsIn,
  type AuthorCopy,
  type Block,
  type Chapter,
  type Desk,
  type Details,
  type DiffLine,
} from './edit';
import { ChapterEditor, type EditorHandle } from './editor';

type TabKey = 'overview' | 'chapters' | 'details';
const TABS: [TabKey, string][] = [
  ['overview', 'Overview'],
  ['chapters', 'Chapters'],
  ['details', 'Details'],
];
const POLL_MS = 4000;
const LATE_MS = 5 * 60_000;

export interface SavedEdit {
  id: string;
  who: string;
  when: string;
  changes: string[];
}

const typing = (e: KeyboardEvent) =>
  !!(e.target as HTMLElement).closest('input,textarea,select,[contenteditable]') || e.metaKey || e.ctrlKey || e.altKey;

/**
 * Review a book (s-book-preview, flow 12 rules 35 to 35c): the overview, its chapters with the whole
 * text to edit, its details, and the decision bar. Changes stay here until Save; the page mounts this
 * again for every saved version.
 */
export function ReviewDesk({
  revisionId,
  bookId,
  version,
  packing,
  packingSince,
  blocked,
  update,
  classic,
  hasCover,
  chapters,
  author,
  details,
  genres,
  facts,
  edits,
  initialTab,
  initialChapter,
  queue,
  children,
}: {
  revisionId: string;
  bookId: string;
  version: number;
  /** The last save is still being checked and packed. */
  packing: boolean;
  packingSince: string | null;
  /** A flag that stops publishing is open. */
  blocked: boolean;
  /** A new version of a live book: it is approved on its Revisions page. */
  update: boolean;
  classic: boolean;
  hasCover: boolean;
  /** Null when the book's text could not be loaded. */
  chapters: Chapter[] | null;
  author: AuthorCopy | null;
  details: Details;
  genres: string[];
  /** Length, price and language, under the details. */
  facts: [string, string][];
  edits: SavedEdit[];
  initialTab: string | undefined;
  initialChapter: number;
  queue: { position: number; total: number; skipHref: string };
  children: ReactNode;
}) {
  const router = useRouter();
  const [toast, show] = useToast();
  const [pending, start] = useTransition();
  const [tab, setTab] = useState<TabKey>(TABS.find(([k]) => k === initialTab)?.[0] ?? 'overview');
  /** The overview's phones load once it is first opened, then stay: they can't start while hidden. */
  const [overview, setOverview] = useState(tab === 'overview');
  const [desk, setDesk] = useState<Desk>(() => {
    const list = chapters ?? [];
    const open = list[initialChapter - 1] ?? list.find(c => !c.front) ?? list[0];
    return newDesk(list, details, open?.key ?? '');
  });
  const [late, setLate] = useState(false);
  const dirty = desk.log.length > 0;
  const locked = pending || (packing && !late);

  // The tab and chapter stay in the address, so a reload or a save comes back to the same place.
  const at = desk.chapters.findIndex(c => c.key === desk.open) + 1;
  useEffect(() => {
    if (!location.pathname.endsWith('/review')) return;
    const q = tab === 'overview' ? '' : `?tab=${tab}${tab === 'chapters' && at ? `&c=${at}` : ''}`;
    if (location.search !== q) history.replaceState(null, '', location.pathname + q);
  }, [tab, at]);

  useEffect(() => {
    if (!packing) return;
    const since = packingSince ? new Date(packingSince).getTime() : Date.now();
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const done = await isPacked(revisionId).catch(() => null);
      if (!live) return;
      if (done) return router.refresh();
      if (Date.now() - since > LATE_MS) setLate(true);
      timer = setTimeout(look, POLL_MS);
    };
    timer = setTimeout(look, POLL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      setLate(false);
    };
  }, [packing, packingSince, revisionId, router]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'j' || typing(e)) return;
      if (!dirty || window.confirm('Leave without saving your changes?')) router.push(queue.skipHref);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [router, queue.skipHref, dirty]);
  useEffect(() => {
    if (!dirty) return;
    const leave = (e: BeforeUnloadEvent) => e.preventDefault();
    // Links inside the console don't unload the page, so they are asked about here.
    const link = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('a[href]');
      if (!a || a.getAttribute('target') === '_blank' || e.metaKey || e.ctrlKey) return;
      if (window.confirm('Leave without saving your changes?')) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('beforeunload', leave);
    document.addEventListener('click', link, true);
    return () => {
      window.removeEventListener('beforeunload', leave);
      document.removeEventListener('click', link, true);
    };
  }, [dirty]);

  const save = () => {
    const meta = detailChanges(details, desk.details);
    if (meta.title !== undefined && !meta.title.trim()) return show('Add the book title.');
    if (meta.genres?.length === 0) return show('Pick at least one genre.');
    const textChanged = desk.chapters !== chapters && desk.log.some(l => l.group !== 'details');
    start(async () => {
      const r = await saveReview(revisionId, version, textChanged ? toSend(desk.chapters) : null, meta).catch(() => null);
      if (!r) return show('Your changes were not saved. Check your connection and try again.');
      if (!r.ok) return show(r.error);
      router.refresh();
    });
  };
  const restore = () =>
    start(async () => {
      const r = await restoreAuthorVersion(revisionId, version).catch(() => null);
      if (!r) return show('That did not work. Check your connection and try again.');
      if (!r.ok) return show(r.error);
      router.refresh();
    });

  const edited = dirty || edits.length > 0;
  const status = pending
    ? 'Saving…'
    : dirty
      ? `${desk.log.length} change${desk.log.length === 1 ? '' : 's'} not saved yet`
      : packing
        ? late
          ? 'Packing is taking longer than usual. It keeps trying; you can come back later.'
          : 'Checking and packing the book again…'
        : blocked
          ? 'A flag blocks publishing. Fix it or send the book back.'
          : edited
            ? 'Checked and packed again. Ready to approve.'
            : 'Ready for your decision.';
  const decision = (href: string, label: string, off: boolean, cls = 'btn btn-g') =>
    off ? (
      <button className={cls} type="button" disabled>
        {label}
      </button>
    ) : (
      <Link className={cls} href={href}>
        {label}
      </Link>
    );

  return (
    <>
      <div className="tabs" role="tablist">
        {TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => (setTab(k), k === 'overview' && setOverview(true))}>
            {label}
          </button>
        ))}
      </div>
      <div className="page">
        <div className="stack s16">
          {tab !== 'chapters' && (
            <Changes desk={desk} edits={edits} classic={classic} locked={locked} onUndo={() => setDesk(undo)} onRestore={restore} />
          )}
          {overview && (
            <div className="stack s16" style={tab === 'overview' ? undefined : { display: 'none' }}>
              {children}
            </div>
          )}
          {tab === 'chapters' &&
            (chapters ? (
              <Chapters desk={desk} setDesk={setDesk} saved={chapters} author={author} locked={locked} show={show} />
            ) : (
              <div className="empty">
                <b>The text could not be loaded</b>
                <span>Check your connection and reload.</span>
              </div>
            ))}
          {tab === 'chapters' && (
            <Changes desk={desk} edits={edits} classic={classic} locked={locked} onUndo={() => setDesk(undo)} onRestore={restore} />
          )}
          {tab === 'details' && (
            <DetailsForm
              key={desk.epoch}
              desk={desk}
              setDesk={setDesk}
              genres={genres}
              facts={facts}
              locked={locked}
              coverHref={`/books/${bookId}/edit?cover=1`}
              hasCover={hasCover}
            />
          )}
        </div>
      </div>
      <div className="decide">
        <div className="decide__q" role="status">
          {status}
        </div>
        <div className="decide__q">
          Book{' '}
          <b>
            {queue.position} of {queue.total}
          </b>{' '}
          ·{' '}
          <Link className="link" href="/books">
            Back to queue
          </Link>
        </div>
        <span className="grow"></span>
        {decision(`/books/${revisionId}/reject`, 'Reject', dirty || pending)}
        {decision(`/books/${revisionId}/sendback`, 'Send back to author', dirty || pending)}
        {dirty && (
          <button className="btn btn-n" type="button" disabled={locked} onClick={save}>
            {pending ? 'Saving…' : 'Save changes'}
          </button>
        )}
        {update
          ? decision(`/books/${revisionId}/revisions`, 'Back to the update', dirty || pending, 'btn btn-p')
          : decision(`/books/${revisionId}/approve`, 'Approve and publish', dirty || pending || packing || blocked, 'btn btn-p')}
        <Link className="btn btn-q sm" href={queue.skipHref}>
          Skip <span className="kbd">J</span>
        </Link>
      </div>
      {toast}
    </>
  );
}

/** What staff changed: not saved yet, and saved, with the way back to the author's version. */
function Changes({
  desk,
  edits,
  classic,
  locked,
  onUndo,
  onRestore,
}: {
  desk: Desk;
  edits: SavedEdit[];
  classic: boolean;
  locked: boolean;
  onUndo: () => void;
  onRestore: () => void;
}) {
  const [ask, setAsk] = useState(false);
  if (!desk.log.length && !edits.length) return null;
  return (
    <div className="panel">
      <div className="panel__head">
        <h2>{edits.length ? 'Staff changes' : 'Your changes'}</h2>
        <span className="sub">
          {classic ? 'The uploaded version is kept' : 'The author’s version is kept, and the author is told when it goes live'}
        </span>
      </div>
      <div className="list">
        {[...desk.log].reverse().map((l, i) => (
          <div className="li" key={`new-${i}`}>
            <span className="li__body">
              <b>{l.text}</b>
              <small>Not saved yet</small>
            </span>
          </div>
        ))}
        {edits.map(e => (
          <div className="li" key={e.id}>
            <span className="li__body">
              {e.changes.map((c, i) => (
                <b key={i}>{c}</b>
              ))}
              <small>{`${e.who}, ${e.when}`}</small>
            </span>
          </div>
        ))}
      </div>
      <div className="panel__foot">
        {desk.log.length > 0 ? (
          <button className="btn btn-g sm" type="button" disabled={locked || !desk.hist.length} onClick={onUndo}>
            Undo last change
          </button>
        ) : ask ? (
          <>
            <span>{`Drop every staff change and use ${classic ? 'the uploaded version' : 'the author’s version'}?`}</span>
            <button className="btn btn-n sm" type="button" disabled={locked} onClick={onRestore}>
              Yes, go back
            </button>
            <button className="btn btn-q sm" type="button" onClick={() => setAsk(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button className="btn btn-g sm" type="button" disabled={locked} onClick={() => setAsk(true)}>
            {classic ? 'Go back to the uploaded version' : 'Go back to the author’s version'}
          </button>
        )}
      </div>
    </div>
  );
}

const marked = (l: DiffLine) => {
  if (l.kind === 'same') return l.html;
  const m = /^(<[a-z0-9]+[^>]*>)([\s\S]*)(<\/[a-z0-9]+>)$/i.exec(l.html);
  return m && m[2] ? `${m[1]}<${l.kind}>${m[2]}</${l.kind}>${m[3]}` : `<${l.kind}>${l.html}</${l.kind}>`;
};

function Chapters({
  desk,
  setDesk,
  saved,
  author,
  locked,
  show,
}: {
  desk: Desk;
  setDesk: (f: (d: Desk) => Desk) => void;
  saved: Chapter[];
  author: AuthorCopy | null;
  locked: boolean;
  show: (m: string) => void;
}) {
  const editor = useRef<EditorHandle>(null);
  const [comparing, setComparing] = useState(false);
  const [splitAt, setSplitAt] = useState<number | null>(null);
  const list = desk.chapters;
  const i = Math.max(0, list.findIndex(c => c.key === desk.open));
  const c = list[i];
  const savedHtml = useMemo(() => new Map(saved.flatMap(x => x.blocks.flatMap(b => (b.id ? [[b.id, b.html] as const] : [])))), [saved]);
  const lines = useMemo(() => (author && c ? compareChapter(c, list, savedHtml, author) : []), [author, c, list, savedHtml]);
  if (!c) return null;

  const open = (key: string) => {
    setSplitAt(null);
    setComparing(false);
    setDesk(d => ({ ...d, open: key }));
  };
  const make = (text: string, chapters: Chapter[] | null, openKey = c.key) => {
    if (!chapters) return;
    setSplitAt(null);
    setDesk(d => change(d, { text }, { chapters, open: openKey }));
  };
  const typed = (blocks: Block[]) =>
    setDesk(d => {
      const now = d.chapters.find(x => x.key === c.key);
      return change(
        d,
        { text: `Edited the text of “${now?.title ?? c.title}”`, group: `text/${c.key}` },
        { chapters: d.chapters.map(x => (x.key === c.key ? { ...x, blocks } : x)) },
      );
    });
  const startSplit = () => {
    const at = editor.current?.cursor() ?? -1;
    if (at < 0) return show('Put the cursor where the new chapter should begin.');
    if (at === 0) return show('That is already the start of this chapter. Put the cursor further down.');
    setSplitAt(at);
  };

  return (
    <div className="ct-chsplit">
      <div className="panel">
        <div className="panel__head">
          <h2>Chapters</h2>
          <span className="sub">{`${list.length} in reading order`}</span>
        </div>
        <div>
          {list.map((x, j) => (
            <div className={`ct-chl${x === c ? ' is-on' : ''}`} key={x.key}>
              <span className="no">{j + 1}</span>
              <button className="nm" type="button" aria-current={x === c} onClick={() => open(x.key)}>
                <b>{x.title || 'Untitled'}</b>
                <small>{`${wordsIn(x.blocks).toLocaleString('en-NG')} words${x.front ? ' · opening page' : ''}`}</small>
              </button>
              <span style={{ display: 'flex' }}>
                <button
                  className="ib up"
                  type="button"
                  disabled={locked || j === 0}
                  aria-label={`Move ${x.title} up`}
                  onClick={() => make(`Moved “${x.title}” up`, moveChapter(list, j, j - 1), desk.open)}
                >
                  <Icon name="chevd" size="s" />
                </button>
                <button
                  className="ib"
                  type="button"
                  disabled={locked || j === list.length - 1}
                  aria-label={`Move ${x.title} down`}
                  onClick={() => make(`Moved “${x.title}” down`, moveChapter(list, j, j + 1), desk.open)}
                >
                  <Icon name="chevd" size="s" />
                </button>
              </span>
            </div>
          ))}
        </div>
      </div>
      <div className="panel">
        <div className="panel__head">
          <h2>{c.title || 'Untitled'}</h2>
        </div>
        <div className="panel__body">
          <form
            className="ct-issue"
            key={`${c.key}/${c.title}`}
            onSubmit={e => {
              e.preventDefault();
              const title = String(new FormData(e.currentTarget).get('t') ?? '').trim();
              if (!title) return show('Give the chapter a title.');
              if (title !== c.title)
                make(`Renamed “${c.title || 'Untitled'}” to “${title}”`, list.map(x => (x === c ? { ...x, title } : x)));
            }}
          >
            <div className="inp">
              <input name="t" defaultValue={c.title} maxLength={200} aria-label="Chapter title" disabled={locked} />
            </div>
            <button className="btn btn-g sm" disabled={locked}>
              Rename
            </button>
          </form>
          <div className="row wrap">
            {joinChapter(list, i) && (
              <button
                className="btn btn-g sm"
                type="button"
                disabled={locked}
                onClick={() => make(`Joined “${c.title}” to “${list[i - 1]!.title}”`, joinChapter(list, i), list[i - 1]!.key)}
              >
                Join to the chapter above
              </button>
            )}
            <button
              className="btn btn-g sm"
              type="button"
              disabled={locked || !removeChapter(list, i)}
              onClick={() => make(`Removed “${c.title}”`, removeChapter(list, i), (list[i - 1] ?? list[i + 1])!.key)}
            >
              Remove chapter
            </button>
          </div>
          {splitAt !== null && (
            <form
              className="ct-issue"
              onSubmit={e => {
                e.preventDefault();
                const title = String(new FormData(e.currentTarget).get('t') ?? '').trim();
                const next = splitChapter(list, i, splitAt, title);
                if (!next) return show('Give the new chapter a title.');
                make(`Split “${c.title}” to make “${title}”`, next, next[i + 1]!.key);
              }}
            >
              <div className="inp">
                <input name="t" placeholder="Title of the new chapter" aria-label="Title of the new chapter" maxLength={200} autoFocus />
              </div>
              <button className="btn btn-p sm" disabled={locked}>
                Split here
              </button>
              <button className="btn btn-q sm" type="button" onClick={() => setSplitAt(null)}>
                Cancel
              </button>
            </form>
          )}
          {comparing ? (
            <div className="ct-edbox">
              <div className="ct-ed" tabIndex={0} aria-label="What changed">
                {lines.map((l, k) => (
                  <div key={k} dangerouslySetInnerHTML={{ __html: marked(l) }}></div>
                ))}
              </div>
              <div className="ct-edfoot">
                <button className="link" type="button" onClick={() => setComparing(false)}>
                  Back to editing
                </button>
                <span>Red is the author’s text, green is the new text.</span>
              </div>
            </div>
          ) : (
            <ChapterEditor key={`${desk.epoch}/${c.key}`} ref={editor} chapter={c} locked={locked} onChange={typed}>
              <button className="link" type="button" disabled={locked} onClick={startSplit}>
                Start a new chapter at the cursor
              </button>
              {!sameAsAuthor(lines) && (
                <button
                  className="link"
                  type="button"
                  onClick={() => {
                    setSplitAt(null);
                    setComparing(true);
                  }}
                >
                  See what changed
                </button>
              )}
            </ChapterEditor>
          )}
        </div>
      </div>
    </div>
  );
}

function DetailsForm({
  desk,
  setDesk,
  genres,
  facts,
  locked,
  coverHref,
  hasCover,
}: {
  desk: Desk;
  setDesk: (f: (d: Desk) => Desk) => void;
  genres: string[];
  facts: [string, string][];
  locked: boolean;
  coverHref: string;
  hasCover: boolean;
}) {
  const [genreOpen, setGenreOpen] = useState(false);
  const form = desk.details;
  const [notes, setNotes] = useState(form.content_notes.join(', '));
  const set = <K extends keyof Details>(k: K, v: Details[K]) =>
    setDesk(d => {
      const next = { ...d.details, [k]: v };
      // What the details were before this run of changes.
      const from = d.log.at(-1)?.group === 'details' ? d.hist.at(-1)!.details : d.details;
      const changed = detailChanges(from, next);
      if (!Object.keys(changed).length) return d.log.at(-1)?.group === 'details' ? { ...undo(d), epoch: d.epoch } : d;
      return change(d, { text: detailText(changed), group: 'details' }, { details: next });
    });
  const text = (k: 'title' | 'subtitle' | 'original_author', label: string, max: number) => (
    <div className="f">
      <label htmlFor={`rd-${k}`}>{label}</label>
      <div className="inp">
        <input id={`rd-${k}`} value={form[k] ?? ''} maxLength={max} disabled={locked} onChange={e => set(k, e.target.value)} />
      </div>
    </div>
  );
  return (
    <div className="panel">
      <div className="panel__head">
        <h2>Book details</h2>
      </div>
      <div className="panel__body">
        <div className="fgrid">
          {text('title', 'Title', 200)}
          {text('subtitle', 'Subtitle', 200)}
          {form.original_author !== undefined && text('original_author', 'Original author', 120)}
          <div className="f full">
            <label htmlFor="rd-desc">Description</label>
            <textarea
              id="rd-desc"
              className="inp ta"
              rows={5}
              maxLength={5000}
              value={form.description}
              disabled={locked}
              onChange={e => set('description', e.target.value)}
            ></textarea>
          </div>
          <div className="f">
            <label id="rd-genres">Genres</label>
            <div className="mwrap">
              <div
                className="inp sel"
                role="button"
                tabIndex={0}
                aria-labelledby="rd-genres"
                aria-expanded={genreOpen}
                aria-disabled={locked}
                onClick={() => !locked && setGenreOpen(o => !o)}
                onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), !locked && setGenreOpen(o => !o))}
              >
                <span>{form.genres.length ? form.genres.join(', ') : 'Up to 3'}</span>
                <Icon name="chevd" size="s" />
              </div>
              {genreOpen && !locked && (
                <div className="menu" style={{ left: 0, right: 'auto' }}>
                  {genres.map(g => {
                    const has = form.genres.includes(g);
                    const next = has ? form.genres.filter(x => x !== g) : [...form.genres, g];
                    const pick = () => next.length <= Math.max(3, form.genres.length) && set('genres', next);
                    return (
                      <a
                        key={g}
                        role="menuitemcheckbox"
                        tabIndex={0}
                        aria-checked={has}
                        onClick={pick}
                        onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick())}
                      >
                        {has ? <b>{g}</b> : g}
                      </a>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="f">
            <label htmlFor="rd-age">Age</label>
            <div className="inp sel">
              <select id="rd-age" value={form.age} style={{ appearance: 'none' }} disabled={locked} onChange={e => set('age', e.target.value)}>
                {!form.age && <option value="">Not set</option>}
                {[...new Set([...AGES, ...(form.age ? [form.age] : [])])].map(a => (
                  <option key={a}>{a}</option>
                ))}
              </select>
              <Icon name="chevd" size="s" />
            </div>
          </div>
          <div className="f full">
            <label htmlFor="rd-notes">Content notes</label>
            <div className="inp">
              <input
                id="rd-notes"
                value={notes}
                placeholder="For example: violence, grief"
                disabled={locked}
                onChange={e => {
                  setNotes(e.target.value);
                  set('content_notes', [...new Set(e.target.value.split(',').map(n => n.trim().slice(0, 40)).filter(Boolean))].slice(0, 10));
                }}
              />
            </div>
            <span className="hint">Up to 10, with a comma between them</span>
          </div>
        </div>
        <dl className="kv tight">
          {facts.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <div className="row">
          <Link className="btn btn-g" href={coverHref}>
            {hasCover ? 'Change cover' : 'Add cover'}
          </Link>
        </div>
      </div>
    </div>
  );
}
