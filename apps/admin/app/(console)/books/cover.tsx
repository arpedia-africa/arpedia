'use client';

import { useState } from 'react';
import { coverSrc, type CoverOf, type CoverSize } from './cover-src';
import { coverClass } from './shared';

/** `.cv`: the book's real cover, or the prototype's drawn one when there is none (or it won't load). */
export function BookCover({
  bookId,
  cover,
  src,
  size,
  title,
  author,
}: {
  bookId: string;
  cover?: CoverOf | null;
  /** An image to show instead of the stored cover (a file just chosen). */
  src?: string;
  size: CoverSize;
  title?: string;
  author?: string;
}) {
  const url = src ?? coverSrc(cover, size);
  const [failed, setFailed] = useState<string | null>(null);
  if (url && failed !== url)
    return (
      <span className={`cv ${size}`}>
        <img
          // An error before React attaches (server-rendered image) is caught by the ref.
          ref={el => {
            if (el?.complete && el.naturalWidth === 0) setFailed(url);
          }}
          src={url}
          alt={title ? `Cover of ${title}` : ''}
          onError={() => setFailed(url)}
        />
      </span>
    );
  return (
    <span className={`cv ${coverClass(bookId)} ${size}`}>
      {title && <b>{title}</b>}
      {author && <small>{author}</small>}
    </span>
  );
}
