// Flow 12 rule 5 (spec check 11-9 / 12-6): files over 5 MB go up in R2 multipart parts on the
// signed upload link, so a dropped connection sends only the parts that never arrived. R2 has no
// "list parts", so the phone keeps each {part, etag} the Worker answered.

/** R2's part size, as the api Worker's `PART_SIZE`: every part but the last is exactly this. */
export const UPLOAD_PART_SIZE = 5 * 1024 * 1024;

export interface UploadedPart {
  part: number;
  etag: string;
}

export interface PartSlice {
  /** 1-based, as the Worker numbers them. */
  part: number;
  start: number;
  length: number;
}

/** A file this size goes up in parts (a smaller one is one PUT). */
export const isMultipart = (size: number, partSize = UPLOAD_PART_SIZE) => size > partSize;

/** Every part of a file: byte offset and length. */
export function partSlices(size: number, partSize = UPLOAD_PART_SIZE): PartSlice[] {
  if (!(size > 0) || !(partSize > 0)) return [];
  const out: PartSlice[] = [];
  for (let start = 0, part = 1; start < size; start += partSize, part++) {
    out.push({ part, start, length: Math.min(partSize, size - start) });
  }
  return out;
}

/** The parts still to send: those with no etag yet. */
export const missingParts = (size: number, done: UploadedPart[], partSize = UPLOAD_PART_SIZE) => {
  const have = new Set(done.map((d) => d.part));
  return partSlices(size, partSize).filter((s) => !have.has(s.part));
};

/** Etags in part order, one per part (a part sent twice keeps its newest etag). */
export function completeParts(done: UploadedPart[]): UploadedPart[] {
  const by = new Map<number, string>();
  for (const d of done) by.set(d.part, d.etag);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([part, etag]) => ({ part, etag }));
}

/** A saved upload link is still worth using when it has more than `marginMs` left. */
export const linkUsable = (expiresAt: string | number, now = Date.now(), marginMs = 2 * 60_000) => {
  const t = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  return Number.isFinite(t) && t - marginMs > now;
};

/** Whether two upload fingerprints (`[source, title, …]`) are for a book of the same title. */
export function sameUploadTitle(a: string, b: string): boolean {
  const title = (f: string) => {
    try {
      return String((JSON.parse(f) as unknown[])[1]).toLowerCase();
    } catch {
      return null;
    }
  };
  const x = title(a);
  return x !== null && x === title(b);
}
