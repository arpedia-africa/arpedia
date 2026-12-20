/**
 * Flow 11 rule 18 (s-studio-processing): the verification Worker marks each stage in the revision's
 * `steps` (`mark_revision_steps`, flow 12). The screen's five server steps follow them, in order.
 */
export const VERIFY_STEPS = [
  'file_read',
  'text_cleaned',
  'chapters_found',
  'preview_built',
  'screened',
] as const;
export type VerifyStep = (typeof VERIFY_STEPS)[number];

/**
 * How many of the five steps are done, counted from the first (a later stamp without the earlier
 * ones doesn't skip ahead). `null` when the Worker hasn't reported any of them yet, so the caller
 * can keep its fallback for an older server.
 */
export function verifyStepsDone(steps: Record<string, unknown> | null | undefined): number | null {
  if (!steps || !VERIFY_STEPS.some((s) => steps[s] != null)) return null;
  let n = 0;
  while (n < VERIFY_STEPS.length && steps[VERIFY_STEPS[n]!] != null) n++;
  return n;
}

/** The latest time any of the five steps was stamped (ms), for "no progress for 30 s". */
export function lastVerifyStepAt(steps: Record<string, unknown> | null | undefined): number | null {
  if (!steps) return null;
  let last: number | null = null;
  for (const s of VERIFY_STEPS) {
    const v = steps[s];
    const t = typeof v === 'string' ? Date.parse(v) : NaN;
    if (!Number.isNaN(t) && (last == null || t > last)) last = t;
  }
  return last;
}
