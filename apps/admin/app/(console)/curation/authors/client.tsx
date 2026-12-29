'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';
import { clearShelf, discardDraft, findAuthors, publishShelf, saveDraft } from '../actions';

export interface ShelfAuthor {
  id: string;
  name: string;
  /** Live books. */
  books: number;
  hidden: boolean;
}

const plural = (n: number, one: string) => `${n.toLocaleString('en-NG')} ${one}${n === 1 ? '' : 's'}`;
const live = (n: number) => (n ? `${plural(n, 'book')} live` : 'No live book yet');

/** Plain-words list of what the draft changes against the live row. */
function changes(was: ShelfAuthor[], now: ShelfAuthor[]): string[] {
  const picks = (l: ShelfAuthor[]) => l.filter(a => !a.hidden).map(a => a.id);
  const [before, after] = [picks(was), picks(now)];
  const out: string[] = [];
  for (const a of now) {
    const old = was.find(w => w.id === a.id);
    if (a.hidden !== !!old?.hidden) out.push(a.hidden ? `${a.name} hidden` : old ? `${a.name} shown` : `${a.name} added`);
    else if (!old) out.push(`${a.name} added`);
    else if (!a.hidden && before.indexOf(a.id) !== after.indexOf(a.id)) out.push(`${a.name} moved to ${after.indexOf(a.id) + 1}`);
  }
  for (const a of was) if (!now.some(x => x.id === a.id)) out.push(a.hidden ? `${a.name} shown` : `${a.name} taken off`);
  return out;
}

/**
 * The authors row: picks in order, then the automatic ones. Every change saves the draft; the app
 * keeps the live row until Publish changes.
 */
export function AuthorsEditor({
  sectionId,
  title,
  live: liveRow,
  draft,
  automatic,
  edited,
}: {
  sectionId: string;
  title: string;
  live: ShelfAuthor[];
  draft: ShelfAuthor[] | null;
  /** Authors with a live book, in the order the row fills itself. */
  automatic: ShelfAuthor[];
  edited: string | null;
}) {
  const router = useRouter();
  const [list, setList] = useState<ShelfAuthor[]>(draft ?? liveRow);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: string; name: string; books: number }[]>([]);
  const [busy, start] = useTransition();
  const [toastNode, showToast] = useToast();
  const picks = list.filter(a => !a.hidden);
  const hidden = list.filter(a => a.hidden);
  const rest = automatic.filter(a => !list.some(x => x.id === a.id));
  const diff = changes(liveRow, list);

  useEffect(() => {
    if (q.trim().length < 2) return setFound([]);
    const t = setTimeout(() => void findAuthors(q).then(setFound), 250);
    return () => clearTimeout(t);
  }, [q]);

  const store = (l: ShelfAuthor[]) =>
    saveDraft(
      sectionId,
      l.map(a => ({ item_type: 'author', item_id: a.id, excluded: a.hidden })),
    );
  const commit = (next: ShelfAuthor[], msg: string) => {
    const prev = list;
    const ordered = [...next.filter(a => !a.hidden), ...next.filter(a => a.hidden)];
    setList(ordered);
    start(async () => {
      const r = await store(ordered);
      if (!r.ok) {
        setList(prev);
        return showToast(r.error ?? "Couldn't save that.");
      }
      // A draft with nothing in it can't be told from no draft, so this one isn't kept.
      if (!ordered.length) return showToast('No picks left. Publish now, or your last picks come back.');
      showToast(msg, () => {
        setList(prev);
        void store(prev);
      });
    });
  };
  const move = (i: number, d: -1 | 1) => {
    const a = picks[i]!;
    const to = i + d;
    if (to < 0) return showToast(`${a.name} is already first`);
    if (to >= picks.length) return showToast(`${a.name} is already last`);
    const next = [...picks];
    next.splice(i, 1);
    next.splice(to, 0, a);
    commit([...next, ...hidden], `${a.name} moved ${d < 0 ? 'up' : 'down'} to ${to + 1}`);
  };
  const pick = (a: { id: string; name: string; books: number }) => {
    if (picks.some(x => x.id === a.id)) return showToast(`${a.name} is already picked`);
    setQ('');
    setFound([]);
    commit([...picks, { ...a, hidden: false }, ...hidden.filter(x => x.id !== a.id)], `${a.name} picked`);
  };
  const hide = (a: ShelfAuthor) =>
    commit([...list.filter(x => x.id !== a.id), { ...a, hidden: true }], `${a.name} is hidden from the row`);
  const drop = (a: ShelfAuthor, msg: string) => commit(list.filter(x => x.id !== a.id), msg);

  return (
    <section className="screen enter">
      <div className="ph">
        <div className="crumbs">
          <Link href="/curation">Discover curation</Link>
          <Icon name="chev" size="s" />
          <span>{title}</span>
        </div>
        <div className="ph__row">
          <div className="ph__title">
            <h1>{title}</h1>
            <div className="ph__meta">
              <span>Your picks first, then authors with a live book</span>
              {edited ? <span>{edited}</span> : null}
            </div>
          </div>
          <div className="ph__acts">
            <button
              type="button"
              className="btn btn-g"
              disabled={busy || !diff.length}
              onClick={() =>
                start(async () => {
                  const r = await discardDraft(sectionId);
                  if (!r.ok) return showToast(r.error ?? "Couldn't discard.");
                  setList(liveRow);
                  showToast('Changes discarded. The row is unchanged in the app.');
                })
              }
            >
              Discard
            </button>
            <button
              type="button"
              className="btn btn-p"
              disabled={busy || !diff.length}
              onClick={() =>
                start(async () => {
                  // An empty list is a row with no picks: it fills itself.
                  const r = list.length ? await publishShelf(sectionId) : await clearShelf(sectionId);
                  if (!r.ok) return showToast(r.error ?? "Couldn't publish.");
                  showToast('The authors row is updated in the app');
                  router.refresh();
                })
              }
            >
              Publish changes
            </button>
          </div>
        </div>
      </div>
      <div className="page">
        <div className="split split--wide">
          <div className="stack s20">
            <div className="panel panel--flush">
              <div className="panel__head">
                <h2>Your picks</h2>
                <label className="search" style={{ position: 'relative' }}>
                  <Icon name="search" size="s" />
                  <input
                    placeholder="Add an author"
                    aria-label="Add an author"
                    value={q}
                    onChange={e => setQ(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && found[0] && pick(found[0])}
                  />
                  {found.length ? (
                    <div className="menu" style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 5 }}>
                      {found.map(a => (
                        <a key={a.id} role="button" tabIndex={0} onClick={() => pick(a)} onKeyDown={e => e.key === 'Enter' && pick(a)}>
                          {a.name} <span className="muted">· {live(a.books)}</span>
                        </a>
                      ))}
                    </div>
                  ) : null}
                </label>
              </div>
              {picks.length === 0 ? (
                <div className="empty" style={{ padding: '40px 24px' }}>
                  <b>No picks</b>
                  <span>The row fills itself with authors who have a live book. Pick an author to put them first.</span>
                </div>
              ) : null}
              {picks.map((a, i) => (
                <div className="ct-item" key={a.id}>
                  <span className="ct-rank">{i + 1}</span>
                  <span className="grow">
                    <b>{a.name}</b>
                    <small>{live(a.books)}</small>
                  </span>
                  <button type="button" className="ib sm" aria-label={`Move ${a.name} up`} onClick={() => move(i, -1)}>
                    <Icon name="arrowup" />
                  </button>
                  <button type="button" className="ib sm" aria-label={`Move ${a.name} down`} onClick={() => move(i, 1)}>
                    <Icon name="arrowdown" />
                  </button>
                  <button
                    type="button"
                    className="ib sm"
                    aria-label={`Take ${a.name} off your picks`}
                    onClick={() => drop(a, `${a.name} is off your picks`)}
                  >
                    <Icon name="x" />
                  </button>
                </div>
              ))}
              {diff.length ? (
                <div className="panel__foot">
                  <span>
                    {plural(diff.length, 'change')} not published yet: {diff.join(', ')}
                  </span>
                </div>
              ) : null}
            </div>
          </div>
          <div className="stack s20">
            <div className="panel panel--flush">
              <div className="panel__head">
                <h2>Fills in on its own</h2>
                <span className="sub">Most books first</span>
              </div>
              {rest.length === 0 ? (
                <div className="empty">
                  <b>Nobody else yet</b>
                  <span>Authors join the row when their first book goes live.</span>
                </div>
              ) : (
                rest.map(a => (
                  <div className="ct-item" key={a.id}>
                    <span className="grow">
                      <b>{a.name}</b>
                      <small>{live(a.books)}</small>
                    </span>
                    <button type="button" className="btn btn-g sm" onClick={() => pick(a)}>
                      Pick
                    </button>
                    <button type="button" className="btn btn-q sm" onClick={() => hide(a)}>
                      Hide
                    </button>
                  </div>
                ))
              )}
            </div>
            {hidden.length > 0 && (
              <div className="panel panel--flush">
                <div className="panel__head">
                  <h2>Hidden from the row</h2>
                </div>
                {hidden.map(a => (
                  <div className="ct-item" key={a.id}>
                    <span className="grow">
                      <b>{a.name}</b>
                      <small>{live(a.books)}</small>
                    </span>
                    <button type="button" className="btn btn-g sm" onClick={() => drop(a, `${a.name} can show again`)}>
                      Show again
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      {toastNode}
    </section>
  );
}
