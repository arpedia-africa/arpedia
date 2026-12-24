'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { Icon } from '@/components/icon';
import { useToast } from '@/components/toast';
import { BookCover } from '../../cover';
import { hasCover, type CoverOf } from '../../cover-src';
import { Drop, put } from '../../new/client';
import { saveCover, saveEdit, startCover } from './actions';

const COVER_MAX = 10 * 1024 * 1024;

/**
 * Add or replace a cover, as a modal over the book's Details tab. With `revisionId` it goes on that
 * open revision; without, it makes a new revision of the live book.
 */
export function CoverModal({
  bookId,
  title,
  heading,
  revisionId,
  current,
  about,
  doneHref,
}: {
  bookId: string;
  title: string;
  heading: string;
  revisionId?: string;
  current: CoverOf | null | undefined;
  /** What saving does and when readers see it. */
  about: string;
  doneHref: string;
}) {
  const router = useRouter();
  const [toast, show] = useToast();
  const [pending, start] = useTransition();
  const [picked, setPicked] = useState<{ file: File; url: string } | null>(null);
  const [note, setNote] = useState('');
  // The upload link while it is valid, so a retry after a failed save reuses the upload.
  const started = useRef<{ cover_token: string; expires_at: string; file: File } | null>(null);
  const closeHref = `/books/${bookId}`;

  useEffect(() => () => void (picked && URL.revokeObjectURL(picked.url)), [picked]);

  const pick = (f: File) => {
    if (!/^image\/(jpeg|png)$/.test(f.type)) return show('Choose a JPG or PNG cover.');
    if (f.size > COVER_MAX) return show('That cover is over 10 MB. Send a smaller one.');
    setPicked({ file: f, url: URL.createObjectURL(f) });
  };

  const save = () => {
    if (!picked) return show('Choose the new cover first.');
    const { file } = picked;
    start(async () => {
      let s = started.current;
      if (!s || s.file !== file || new Date(s.expires_at).getTime() < Date.now() + 60_000) {
        const r = await startCover(bookId, revisionId);
        if (!r.ok) return show(r.error);
        if (!(await put(r.data.upload, file)))
          return show("The cover didn't upload. Check your connection and press Save again.");
        s = started.current = { ...r.data, file };
      }
      const r = revisionId
        ? await saveCover(bookId, revisionId, s.cover_token, note)
        : await saveEdit(bookId, {}, note, s.cover_token);
      if (!r.ok) {
        if (r.error.includes('already saved')) started.current = null;
        return show(r.error);
      }
      router.push(doneHref);
    });
  };

  return (
    <section className="screen overlay enter">
      <Link className="backdrop" href={closeHref} aria-label="Close"></Link>
      <div className="modal" role="dialog" aria-label={heading}>
        <div className="modal__h">
          <div className="grow">
            <h2>{heading}</h2>
            <p>{about}</p>
          </div>
          <Link className="ib" href={closeHref} aria-label="Close">
            <Icon name="x" />
          </Link>
        </div>
        <div className="modal__b">
          {(hasCover(current) || picked) && (
            <div className="ct-cover">
              {hasCover(current) && (
                <div className="stack s8">
                  <BookCover bookId={bookId} cover={current} size="x120" title={title} />
                  <small className="muted">Now</small>
                </div>
              )}
              {picked && (
                <div className="stack s8">
                  <BookCover bookId={bookId} src={picked.url} size="x120" title={title} />
                  <small className="muted">New</small>
                </div>
              )}
            </div>
          )}
          <Drop
            title="New cover"
            hint="JPG or PNG, at least 1600 × 2560"
            accept="image/jpeg,image/png"
            file={picked?.file ?? null}
            onFile={pick}
            button="Choose cover"
            style={{ padding: 16 }}
          />
          <div className="f">
            <label htmlFor="cv-note">Note for the audit log</label>
            <div className="inp">
              <input
                id="cv-note"
                value={note}
                maxLength={500}
                aria-label="Note for the audit log"
                placeholder="Optional, for example: author sent a sharper cover"
                onChange={e => setNote(e.target.value)}
              />
            </div>
          </div>
        </div>
        <div className="modal__f">
          <Link className="btn btn-g" href={closeHref}>
            Cancel
          </Link>
          <button className="btn btn-p" type="button" disabled={pending} onClick={save}>
            {pending ? 'Saving…' : 'Save cover'}
          </button>
        </div>
      </div>
      {toast}
    </section>
  );
}
