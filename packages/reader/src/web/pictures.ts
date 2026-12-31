// Pictures never hold up a chapter's text (flow 04 rule 2). foliate fetches every picture of a chapter,
// one after another, before it shows a word. Here they are asked for together: those that arrive at
// once (already on the phone) are in the page from the start, the others are filled in behind the text.

/** How long a chapter waits for its pictures. */
const WAIT_MS = 250;
/** Holds a late picture's place: one transparent pixel. */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
export const LATE = 'data-arp-src';

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

export function makePictures(read: (path: string) => Promise<Uint8Array | null>, waitMs = WAIT_MS) {
  /** path → its blob address, shared by the chapters that use it and dropped with the last of them. */
  const urls = new Map<string, Promise<string | null>>();
  const used = new Map<string, Set<string>>(); // chapter file → its pictures

  const url = (path: string) => {
    let u = urls.get(path);
    if (!u) {
      u = read(path).then(
        (bytes) => {
          if (!bytes) return null;
          const type = TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'image/jpeg';
          return URL.createObjectURL(new Blob([bytes.slice().buffer], { type }));
        },
        () => null,
      );
      urls.set(path, u);
      // One that failed is asked for again when the chapter opens next.
      void u.then((x) => {
        if (!x && urls.get(path) === u) urls.delete(path);
      });
    }
    return u;
  };

  /** A chapter's html about to be shown: its pictures' addresses put in, or left for `fill`. */
  async function place(html: string, chapter: string): Promise<string> {
    const paths = new Set([...html.matchAll(/<img\b[^>]*?\ssrc="(img\/[^"]+)"/g)].map((m) => m[1]!));
    if (!paths.size) return html;
    used.set(chapter, paths);
    const here = new Map<string, string>();
    const all = Promise.all(
      [...paths].map(async (p) => {
        const u = await url(p);
        if (u) here.set(p, u);
      }),
    );
    await Promise.race([all, new Promise((r) => setTimeout(r, waitMs))]);
    const now = new Map(here); // what arrives from here on is `fill`'s
    return html.replace(/(<img\b[^>]*?\s)src="(img\/[^"]+)"/g, (_, before: string, p: string) =>
      now.has(p) ? `${before}src="${now.get(p)}"` : `${before}src="${BLANK}" ${LATE}="${p}"`,
    );
  }

  /** The chapter is on screen: its late pictures go in as they arrive. `shown` runs after each. */
  function fill(doc: Document, shown: () => void) {
    for (const img of Array.from(doc.querySelectorAll<HTMLImageElement>(`img[${LATE}]`))) {
      const path = img.getAttribute(LATE)!;
      void url(path).then((u) => {
        if (!u) return;
        img.addEventListener('load', shown, { once: true });
        img.removeAttribute(LATE);
        img.src = u;
      });
    }
  }

  /** The chapter was closed: pictures no other open chapter uses leave memory. */
  function release(chapter: string) {
    const mine = used.get(chapter);
    if (!mine) return;
    used.delete(chapter);
    for (const p of mine) {
      if ([...used.values()].some((s) => s.has(p))) continue;
      const u = urls.get(p);
      urls.delete(p);
      void u?.then((x) => x && URL.revokeObjectURL(x));
    }
  }

  return { place, fill, release };
}
