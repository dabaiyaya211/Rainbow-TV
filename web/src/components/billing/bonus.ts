import { DEFAULT_REPEAT_TIERS, type RepeatBonusTier } from '@shared/prism-pricing';

// Cloud applies the highest matching tier to the whole purchase, not marginal bands.
export const repeatTiers: RepeatBonusTier[] = DEFAULT_REPEAT_TIERS.map((tier) => ({ ...tier }));

export function repeatPercent(amount: number, tiers: readonly RepeatBonusTier[] = repeatTiers) {
  let matched = 0;
  for (const tier of tiers) {
    if (amount >= tier.minimum && tier.percent > matched) {
      matched = tier.percent;
    }
  }
  return matched;
}
