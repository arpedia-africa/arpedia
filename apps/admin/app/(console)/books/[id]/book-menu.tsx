'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';
import { setClassic } from '../actions';

/** A header button that only explains (the prototype's data-toast actions). */
export function ToastButton({ label, message, className }: { label: string; message: string; className: string }) {
  const [toast, show] = useToast();
  return (
    <>
      <button className={className} type="button" onClick={() => show(message)}>
        {label}
      </button>
      {toast}
    </>
  );
}

/**
 * The book header's ⋯ menu (s-book): app preview, edit details, chapters, replace cover, Arpedia
 * Classics, Unpublish. Edit
 * details and Replace cover open /books/[id]/edit (flow 12 rule 41).
 */
export function BookMenu({
  bookId,
  title,
  live,
  classic,
  coverLabel,
  coverWhyNot,
}: {
  bookId: string;
  title: string;
  live: boolean;
  /** In Arpedia Classics: Arpedia is its author. */
  classic: boolean;
  /** "Add cover" or "Replace cover". */
  coverLabel: string;
  /** Why the cover can't change now, or null when it can. */
  coverWhyNot: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [toast, show] = useToast();
  const router = useRouter();
  const [pending, start] = useTransition();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const pick = (msg: string) => () => {
    setOpen(false);
    show(msg);
  };
  const toggleClassic = () => {
    setOpen(false);
    start(async () => {
      const r = await setClassic(bookId, !classic);
      show(r.ok ? r.message : r.error);
      if (r.ok) router.refresh();
    });
  };
  return (
    <div className="mwrap" ref={ref}>
      <button
        className="ib"
        type="button"
        aria-expanded={open}
        aria-label="More actions"
        disabled={pending}
        onClick={() => setOpen(o => !o)}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div className="menu">
          <a role="button" tabIndex={0} onClick={pick(`Open ${title} in the Arpedia app to preview it as a reader.`)}>
            Open in app preview
          </a>
          {live ? (
            <Link href={`/books/${bookId}/edit`} onClick={() => setOpen(false)}>
              Edit details
            </Link>
          ) : (
            <a role="button" tabIndex={0} onClick={pick('Details change through a new revision once the book is live.')}>
              Edit details
            </a>
          )}
          {live && (
            <Link href={`/books/${bookId}/chapters`} onClick={() => setOpen(false)}>
              Chapters
            </Link>
          )}
          {coverWhyNot === null ? (
            <Link href={`/books/${bookId}/edit?cover=1`} onClick={() => setOpen(false)}>
              {coverLabel}
            </Link>
          ) : (
            <a role="button" tabIndex={0} onClick={pick(coverWhyNot)}>
              {coverLabel}
            </a>
          )}
          <a role="button" tabIndex={0} onClick={toggleClassic}>
            {classic ? 'Take out of Classics' : 'Move to Arpedia Classics'}
          </a>
          {live && (
            <>
              <hr />
              <Link className="danger" href={`/books/${bookId}/unpublish`}>
                Unpublish…
              </Link>
            </>
          )}
        </div>
      )}
      {toast}
    </div>
  );
}
