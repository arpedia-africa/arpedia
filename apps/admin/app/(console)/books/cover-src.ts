// Plain helpers, apart from the client component in cover.tsx, so server pages can call them too.

/** A revision's cover columns. The key is set before the file arrives; the hash says it did. */
export interface CoverOf {
  cover_key: string | null;
  cover_sha256: string | null;
}

export const hasCover = (c: CoverOf | null | undefined): c is CoverOf => !!c?.cover_key && !!c.cover_sha256;

export type CoverSize = 'x32' | 'x40' | 'x56' | 'x80' | 'x120' | 'x160';
/** The stored JPEG width that stays sharp at 2x for each drawn size. */
const WIDTH: Record<CoverSize, number> = { x32: 120, x40: 120, x56: 120, x80: 240, x120: 240, x160: 480 };

export function coverSrc(c: CoverOf | null | undefined, size: CoverSize) {
  const id = hasCover(c) ? /^src\/([0-9a-f-]{36})\/cover$/i.exec(c.cover_key!)?.[1] : undefined;
  return id ? `/covers/${id}?w=${WIDTH[size]}` : null;
}

/** A book's current cover, for lists that know the book but not its revision. */
export const bookCoverSrc = (bookId: string, size: CoverSize) => `/covers/book/${bookId}?w=${WIDTH[size]}`;
