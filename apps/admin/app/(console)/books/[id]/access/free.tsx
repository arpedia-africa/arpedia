'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useToast } from '@/components/toast';
import { setFree } from './actions';

/**
 * Free to read (flow 03): any signed-in reader opens the whole book, with no plan and no credits. A
 * change needs a reason for the audit log. Classics are always free, so their switch is locked on.
 */
export function FreeSwitch({
  bookId,
  free,
  classic,
  canChange,
}: {
  bookId: string;
  free: boolean;
  classic: boolean;
  canChange: boolean;
}) {
  const router = useRouter();
  const [toast, show] = useToast();
  const [pending, start] = useTransition();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const on = free || classic;

  const save = () =>
    start(async () => {
      const r = await setFree(bookId, !free, reason);
      show(r.ok ? r.message : r.error);
      if (!r.ok) return;
      setAsking(false);
      setReason('');
      router.refresh();
    });

  return (
    <div className="panel panel--flush">
      <div className="panel__head">
        <h2>Free to read</h2>
      </div>
      <div className="setrow">
        <span className="setrow__b">
          <b>{on ? 'Free for every reader' : 'Readers pay for this book'}</b>
          <small>
            {classic
              ? 'Arpedia Classics are always free.'
              : on
                ? 'No plan or credits needed. The author earns nothing from it. Turning this off brings the old price back.'
                : 'When this is on, no plan or credits are needed and the author earns nothing from it. Nobody is refunded.'}
          </small>
        </span>
        <button
          type="button"
          className={`switch${on ? ' on' : ''}`}
          role="switch"
          aria-checked={on}
          aria-label="Free to read"
          aria-disabled={classic || !canChange}
          onClick={() => {
            if (classic) return show('Arpedia Classics are always free.');
            if (!canChange) return show('Only Publishers and Super admins can change this.');
            setAsking(a => !a);
          }}
        />
      </div>
      {asking && (
        <form
          className="panel__body"
          onSubmit={e => {
            e.preventDefault();
            if (!reason.trim()) return show('Add a reason. It goes in the audit log.');
            save();
          }}
        >
          <div className="f">
            <label htmlFor="ac-free-r">{free ? 'Why it costs credits again' : 'Why it is free'}</label>
            <div className="inp">
              <input
                id="ac-free-r"
                autoFocus
                value={reason}
                maxLength={300}
                placeholder="For example: the author asked for it"
                onChange={e => setReason(e.target.value)}
              />
            </div>
          </div>
          <div className="row">
            <button className="btn btn-p sm" type="submit" disabled={pending || !reason.trim()}>
              {free ? 'Bring the price back' : 'Make it free'}
            </button>
            <button className="btn btn-q sm" type="button" disabled={pending} onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {toast}
    </div>
  );
}
