import { describe, expect, it } from 'vitest';
import { coverTarget } from './cover-target';

const open = (status: string, draft_step: string | null = null) => ({ id: 'r2', revision_no: 2, status, draft_step });

describe('coverTarget', () => {
  it('sets the cover on a revision nobody has approved yet', () => {
    for (const s of ['with_desk', 'needs_fixes', 'ready_for_review'])
      expect(coverTarget('draft', open(s))).toEqual({ kind: 'set', revisionId: 'r2', revisionNo: 2 });
    expect(coverTarget('draft', open('draft', 'chapters')).kind).toBe('set');
    expect(coverTarget('live', open('ready_for_review')).kind).toBe('set');
  });

  it('makes a new revision for a live book with nothing open', () => {
    expect(coverTarget('live', undefined)).toEqual({ kind: 'revise' });
  });

  it('says why when it cannot change', () => {
    expect(coverTarget('scheduled', open('scheduled'))).toEqual({ kind: 'none', why: expect.stringMatching(/scheduled/) });
    expect(coverTarget('draft', open('processing'))).toEqual({ kind: 'none', why: expect.stringMatching(/processed/) });
    expect(coverTarget('draft', open('draft', 'upload'))).toEqual({ kind: 'none', why: expect.stringMatching(/arrived/) });
    expect(coverTarget('unpublished', undefined)).toEqual({ kind: 'none', why: expect.stringMatching(/Republish/) });
    expect(coverTarget('draft', undefined)).toEqual({ kind: 'none', why: expect.stringMatching(/author/) });
    expect(coverTarget('taken_down', open('needs_fixes'))).toEqual({ kind: 'none', why: expect.stringMatching(/closed/) });
  });
});
