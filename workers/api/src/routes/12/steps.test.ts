import { describe, expect, it, vi } from 'vitest';
import { markSteps } from './pipeline';

// Spec check 11-10 (flow 11 rule 18): verify marks each stage for the processing screen
// (pgTAP 12_verify_steps_test.sql); progress never stops the check.
const REV = { id: '0a1b2c3d-0000-4000-a000-0000000000f1', generation: 3 };

describe('markSteps', () => {
  it('marks the stages for this run', async () => {
    const rpc = vi.fn(async () => ({ data: true, error: null }));
    await markSteps({ rpc } as never, REV, ['text_cleaned', 'chapters_found']);
    expect(rpc).toHaveBeenCalledWith('mark_revision_steps', {
      p_rev: REV.id,
      p_generation: 3,
      p_steps: ['text_cleaned', 'chapters_found'],
    });
  });

  it('never throws, whether the database refuses or is down', async () => {
    const refused = vi.fn(async () => ({ data: null, error: { message: 'nope' } }));
    await expect(markSteps({ rpc: refused } as never, REV, ['file_read'])).resolves.toBeUndefined();
    const down = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    await expect(markSteps({ rpc: down } as never, REV, ['screened'])).resolves.toBeUndefined();
  });
});
