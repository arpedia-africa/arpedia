import Link from 'next/link';
import type { ReactNode } from 'react';
import { Icon } from '@/components/icon';

/** The Chapters page header: crumbs, cover, title and the page's actions. */
export function ChaptersHead({
  bookId,
  title,
  meta,
  cover,
  children,
}: {
  bookId: string;
  title: string;
  meta: string[];
  cover: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="ph">
      <div className="crumbs">
        <Link href="/books">Books</Link>
        <Icon name="chev" size="s" />
        <Link href={`/books/${bookId}`}>{title}</Link>
        <Icon name="chev" size="s" />
        <span>Chapters</span>
      </div>
      <div className="ph__row">
        {cover}
        <div className="ph__title">
          <h1>{title}</h1>
          <div className="ph__meta">
            {meta.map(m => (
              <span key={m}>{m}</span>
            ))}
          </div>
        </div>
        <div className="ph__acts">{children}</div>
      </div>
    </div>
  );
}
