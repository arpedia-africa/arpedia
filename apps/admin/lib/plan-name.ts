import { PERIOD_MONTHS, TIER_MONTHLY, type PlanPeriod, type PlanTier } from '@arpedia/core';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "standard_yearly" → { tier: 'standard', period: 'yearly' }; the old codes (monthly…) have no tier. */
export function splitPlanCode(code: string | null | undefined): { tier: PlanTier | null; period: PlanPeriod | null } {
  const [a, b] = (code ?? '').split('_');
  if (a && b && a in TIER_MONTHLY && b in PERIOD_MONTHS) return { tier: a as PlanTier, period: b as PlanPeriod };
  if (a && !b && a in PERIOD_MONTHS) return { tier: null, period: a as PlanPeriod };
  return { tier: null, period: null };
}

/** "Standard · yearly" for new plan codes; old ones (monthly, quarterly, yearly) keep their name: "Quarterly". */
export function planName(code: string | null | undefined): string {
  if (!code) return '';
  const { tier, period } = splitPlanCode(code);
  return tier && period ? `${TIER_MONTHLY[tier].name} · ${period}` : cap(code);
}
