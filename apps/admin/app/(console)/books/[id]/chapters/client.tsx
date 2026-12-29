'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState, useTransition, type ReactNode } from 'react';
import { arrangeChapters, replayEdits, type ChapterEdit, type OutlineChapter } from '@arpedia/core';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';
import { discardChapters, saveChapters } from './actions';
import { ChaptersHead } from './head';

const n0 = (n: number) => n.toLocaleString('en-NG');
const count = (n: number, one: string) => `${n0(n)} ${one}${n === 1 ? '' : 's'}`;

/** Loads the page again every few seconds while the book is being checked or priced. */
export function Refresh() {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && router.refresh(), 5000);
    return () => clearInterval(t);
  }, [router]);
  return null;
}

/**
 * The chapter list with the open chapter beside it. Every change is kept as an edit and shown at once;
 * Undo takes the last one back, and nothing is sent until Save.
 */
export function ArrangeChapters({
  bookId,
  revisionId,
  title,
  meta,
  cover,
  live,
  discardable,
  revisionNo,
  liveNo,
  chapters,
  flags,
}: {
  bookId: string;
  revisionId: string;
  title: string;
  meta: string[];
  cover: ReactNode;
  /** The chapters readers have now; saving makes the next revision. */
  live: boolean;
  /** Changes to a live book that were saved but not sent on: they can be dropped. */
  discardable: boolean;
  revisionNo: number;
  liveNo: number | null;
  chapters: OutlineChapter[];
  flags: { id: string; message: string; blocking: boolean }[];
}) {
  const router = useRouter();
  const [toast, show] = useToast();
  const [pending, start] = useTransition();
  const [edits, setEdits] = useState<ChapterEdit[]>([]);
  const [openKey, setOpenKey] = useState(chapters[0]?.key ?? '');
  const [drag, setDrag] = useState<number | null>(null);
  const list = useMemo(() => replayEdits(chapters, edits), [chapters, edits]);
  const at = Math.max(0, list.findIndex(c => c.key === openKey));
  const open = list[at];
  const numbered = list.filter(c => !c.front).length;

  useEffect(() => {
    if (!edits.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [edits.length]);

  const undo = () => setEdits(es => es.slice(0, -1));
  const edit = (e: ChapterEdit, msg: string, no: string) => {
    if (!arrangeChapters(list, e)) return show(no);
    setEdits(es => [...es, e]);
    show(msg, undo);
  };
  const name = (i: number) => list[i]?.title || 'Untitled chapter';
  const move = (i: number, to: number) =>
    edit({ op: 'move', ord: i, to }, `${name(i)} moved to ${to + 1}`, to < 0 ? `${name(i)} is already first` : `${name(i)} is already last`);
  const remove = (i: number) => {
    const next = list[i + 1] ?? list[i - 1];
    if (list[i]?.key === openKey && next) setOpenKey(next.key);
    edit({ op: 'remove', ord: i }, `${name(i)} removed`, 'A book needs at least one chapter.');
  };

  const save = () => {
    if (live && !edits.length) return show('Nothing changed yet.');
    start(async () => {
      const r = await saveChapters({ bookId, revisionId, live }, edits);
      if (!r.ok) {
        show(r.error);
        // Saved but not sent on: the page now opens the new draft, with nothing left to save twice.
        if (r.revisionId) {
          setEdits([]);
          router.refresh();
        }
        return;
      }
      setEdits([]);
      router.replace(`/books/${bookId}/chapters?sent=1`);
      router.refresh();
    });
  };

  const discard = () =>
    start(async () => {
      const r = await discardChapters(bookId, revisionId);
      if (!r.ok) return show(r.error);
      setEdits([]);
      router.replace(`/books/${bookId}`);
      router.refresh();
    });

  return (
    <section className="screen enter">
      <ChaptersHead bookId={bookId} title={title} meta={[...meta, count(numbered, 'chapter')]} cover={cover}>
        {discardable && (
          <button className="btn btn-q" type="button" disabled={pending} aria-disabled={pending} onClick={discard}>
            Discard the changes
          </button>
        )}
        <button
          className="btn btn-g"
          type="button"
          disabled={pending || !edits.length}
          aria-disabled={pending || !edits.length}
          onClick={undo}
        >
          Undo
        </button>
        <button
          className="btn btn-p"
          type="button"
          disabled={pending || (live && !edits.length)}
          aria-disabled={pending || (live && !edits.length)}
          onClick={save}
        >
          {pending ? 'Saving…' : 'Save and send to review'}
        </button>
      </ChaptersHead>
      <div className="page">
        {flags.map(f => (
          <div key={f.id} className={`note ${f.blocking ? 'warn' : 'info'}`}>
            <span className="grow">
              <span>{f.message}</span>
            </span>
          </div>
        ))}
        <span className="hint">
          {live
            ? `Saved as revision ${revisionNo}. Readers keep revision ${liveNo} until it is published.`
            : 'Open a chapter to read it. Nothing is saved until you press Save.'}
        </span>
        <div className="ct-two">
          <div className="panel panel--flush">
            <div className="panel__head">
              <h2>Order in the book</h2>
              <span className="sub">{edits.length ? `${count(edits.length, 'change')} not saved` : 'Drag to move'}</span>
            </div>
            {list.map((c, i) => (
              <div
                key={c.key}
                className="ct-item"
                draggable
                onDragStart={() => setDrag(i)}
                onDragOver={e => e.preventDefault()}
                onDrop={() => {
                  if (drag !== null && drag !== i) move(drag, i);
                  setDrag(null);
                }}
                onDragEnd={() => setDrag(null)}
                style={{
                  cursor: 'pointer',
                  opacity: drag === i ? 0.5 : undefined,
                  background: i === at ? 'var(--org-tint)' : undefined,
                }}
                onClick={() => setOpenKey(c.key)}
              >
                <span className="ct-rank">{i + 1}</span>
                <span
                  className="grow"
                  role="button"
                  tabIndex={0}
                  aria-pressed={i === at}
                  onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setOpenKey(c.key))}
                >
                  <b>{c.title || 'Untitled chapter'}</b>
                  <small>{[count(c.words, 'word'), c.front ? 'Opening page' : null].filter(Boolean).join(' · ')}</small>
                </span>
                <button
                  type="button"
                  className="ib sm"
                  aria-label={`Move ${name(i)} up`}
                  onClick={e => (e.stopPropagation(), move(i, i - 1))}
                >
                  <Icon name="arrowup" />
                </button>
                <button
                  type="button"
                  className="ib sm"
                  aria-label={`Move ${name(i)} down`}
                  onClick={e => (e.stopPropagation(), move(i, i + 1))}
                >
                  <Icon name="arrowdown" />
                </button>
                <button
                  type="button"
                  className="ib sm"
                  aria-label={`Remove ${name(i)}`}
                  onClick={e => (e.stopPropagation(), remove(i))}
                >
                  <Icon name="x" />
                </button>
              </div>
            ))}
          </div>
          {open && (
            <OpenChapter
              // A new title or a join starts the form again from what the chapter is now.
              key={`${open.key}:${open.title}:${open.paras.length}`}
              chapter={open}
              above={at > 0 ? name(at - 1) : null}
              onRename={t => edit({ op: 'rename', ord: at, title: t }, `Renamed to ${t}`, 'Write a title first.')}
              onJoin={() => {
                setOpenKey(list[at - 1]!.key);
                edit({ op: 'merge_up', ord: at }, `Joined to ${name(at - 1)}`, 'The first chapter has nothing above it.');
              }}
              onRemove={() => remove(at)}
              onSplit={(p, t) => {
                setOpenKey(`${open.key}/${p}`);
                edit({ op: 'split', ord: at, at: p, title: t }, `${t} is now its own chapter`, 'Nothing to split there.');
              }}
            />
          )}
        </div>
      </div>
      {toast}
    </section>
  );
}

/** The open chapter: its title, Join and Remove, and its text with a place to start a new chapter. */
function OpenChapter({
  chapter,
  above,
  onRename,
  onJoin,
  onRemove,
  onSplit,
}: {
  chapter: OutlineChapter;
  /** The chapter Join adds this one to, or null for the first. */
  above: string | null;
  onRename: (title: string) => void;
  onJoin: () => void;
  onRemove: () => void;
  onSplit: (at: number, title: string) => void;
}) {
  const [title, setTitle] = useState(chapter.title);
  const [split, setSplit] = useState<{ at: number; title: string } | null>(null);
  return (
    <div className="panel" style={{ position: 'sticky', top: 12 }}>
      <div className="panel__head">
        <h2>{chapter.title || 'Untitled chapter'}</h2>
      </div>
      <div className="panel__body">
        <form
          className="ct-issue"
          onSubmit={e => {
            e.preventDefault();
            const t = title.trim();
            if (t !== chapter.title) onRename(t);
          }}
        >
          <div className="inp">
            <input value={title} maxLength={200} aria-label="Chapter title" onChange={e => setTitle(e.target.value)} />
          </div>
          <button className="btn btn-g sm" type="submit" disabled={!title.trim() || title.trim() === chapter.title}>
            Rename
          </button>
        </form>
        <div className="row">
          {above !== null && (
            <button className="btn btn-g sm" type="button" onClick={onJoin}>
              {`Join to “${above.length > 28 ? `${above.slice(0, 27)}…` : above}”`}
            </button>
          )}
          <button className="btn btn-g sm" type="button" onClick={onRemove}>
            Remove chapter
          </button>
        </div>
        <div className="pp-sample" tabIndex={0} aria-label="Chapter text" style={{ maxHeight: '56vh', overflow: 'auto' }}>
          {chapter.paras.map((p, i) => (
            <div key={i} className="stack s4">
              {i > 0 &&
                (split?.at === i ? (
                  <form
                    className="ct-issue"
                    onSubmit={e => {
                      e.preventDefault();
                      if (split.title.trim()) onSplit(i, split.title.trim());
                    }}
                  >
                    <div className="inp">
                      <input
                        autoFocus
                        value={split.title}
                        maxLength={200}
                        placeholder="New chapter title"
                        aria-label="New chapter title"
                        onChange={e => setSplit({ at: i, title: e.target.value })}
                        onKeyDown={e => e.key === 'Escape' && setSplit(null)}
                      />
                    </div>
                    <button className="btn btn-p sm" type="submit" disabled={!split.title.trim()}>
                      Split here
                    </button>
                    <button className="btn btn-q sm" type="button" onClick={() => setSplit(null)}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <a
                    className="link"
                    role="button"
                    tabIndex={0}
                    style={{ fontFamily: 'var(--f-ui)', fontSize: 12.5 }}
                    // A short line is usually the new chapter's own heading.
                    onClick={() => setSplit({ at: i, title: p.text.length <= 80 ? p.text : '' })}
                    onKeyDown={e =>
                      e.key === 'Enter' && (e.preventDefault(), setSplit({ at: i, title: p.text.length <= 80 ? p.text : '' }))
                    }
                  >
                    Start a new chapter here
                  </a>
                ))}
              <span>{p.text}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
