import { describe, expect, it } from 'vitest';
import {
  completeParts,
  isMultipart,
  linkUsable,
  sameUploadTitle,
  missingParts,
  partSlices,
  UPLOAD_PART_SIZE,
} from './multipart';

const MB = 1024 * 1024;

describe('multipart upload plan', () => {
  it('sends 5 MB and smaller as one PUT', () => {
    expect(isMultipart(5 * MB)).toBe(false);
    expect(isMultipart(5 * MB + 1)).toBe(true);
    expect(UPLOAD_PART_SIZE).toBe(5 * MB);
  });

  it('cuts a file into 5 MB parts with a short last one', () => {
    const s = partSlices(12 * MB);
    expect(s).toEqual([
      { part: 1, start: 0, length: 5 * MB },
      { part: 2, start: 5 * MB, length: 5 * MB },
      { part: 3, start: 10 * MB, length: 2 * MB },
    ]);
    expect(partSlices(10 * MB)).toHaveLength(2);
    expect(partSlices(0)).toEqual([]);
  });

  it('resumes with only the parts that have no etag', () => {
    const left = missingParts(12 * MB, [
      { part: 1, etag: 'a' },
      { part: 3, etag: 'c' },
    ]);
    expect(left.map((p) => p.part)).toEqual([2]);
    expect(missingParts(12 * MB, [])).toHaveLength(3);
  });

  it('completes in part order, newest etag wins', () => {
    expect(
      completeParts([
        { part: 2, etag: 'b' },
        { part: 1, etag: 'a' },
        { part: 2, etag: 'b2' },
      ]),
    ).toEqual([
      { part: 1, etag: 'a' },
      { part: 2, etag: 'b2' },
    ]);
  });

  it('refreshes links that are about to lapse', () => {
    const now = Date.parse('2026-11-29T10:00:00Z');
    expect(linkUsable('2026-11-29T10:10:00Z', now)).toBe(true);
    expect(linkUsable('2026-11-29T10:01:00Z', now)).toBe(false);
    expect(linkUsable('nonsense', now)).toBe(false);
  });
});

describe('sameUploadTitle', () => {
  const f = (title: string, uri = 'a') =>
    JSON.stringify(['epub', title, '', 'About', ['Fiction'], uri, 1, 'c', 2]);
  it('continues a stopped upload of the same book with another file', () => {
    expect(sameUploadTitle(f('Three People'), f('three people', 'b'))).toBe(true);
  });
  it('never takes over another book', () => {
    expect(sameUploadTitle(f('Young People Abroad'), f('Three People'))).toBe(false);
    expect(sameUploadTitle('not json', f('Three People'))).toBe(false);
  });
});
