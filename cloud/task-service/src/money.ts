// Money conversions for the yuan (RMB) display and for redeem codes.
//
// The ledger is in integer "quota" (our own unit; 1 USD = quota_per_usd, and sub2api keeps the same money as dollars). The customer
// sees yuan. Face values are integer fen (1/100 yuan). The sale rate is stored as an
// integer too (yuan per USD x 1,000,000) so no floating point touches money. BigInt is
// used for the intermediate products because they exceed 2^53.
import type { CnyPricing } from './config.ts';

const MICROS = 1_000_000n;

export const rateMicros = (cny: CnyPricing): number => Math.round(cny.cny_per_usd * 1_000_000);

/**
 * Quota granted for a face value in fen. Rounded UP to the next whole quota (at most one quota,
 * about 0.00001 yuan, in the customer's favour) so that the balance display, which rounds down,
 * shows exactly the face value after a top-up (¥100.00 in, ¥100.00 shown) instead of ¥99.99.
 */
export function fenToQuota(fen: number, quotaPerUsd: number, cnyPerUsdMicros: number): number {
  const den = BigInt(cnyPerUsdMicros) * 100n;
  const q = (BigInt(fen) * BigInt(quotaPerUsd) * MICROS + den - 1n) / den;
  return Number(q > 0n ? q : 1n);
}

/** Show a quota amount as fen (rounded down, so the display never promises more than the balance). */
export function quotaToFen(quota: number, quotaPerUsd: number, cnyPerUsdMicros: number): number {
  if (quota <= 0) return 0;
  return Number((BigInt(quota) * BigInt(cnyPerUsdMicros) * 100n) / (BigInt(quotaPerUsd) * MICROS));
}

/** 1234 -> "12.34" */
export function fenToYuanString(fen: number): string {
  const neg = fen < 0 ? '-' : '';
  const a = Math.abs(fen);
  return `${neg}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

/** Customer-facing view of a quota amount. */
export function cnyView(quota: number, quotaPerUsd: number, cny: CnyPricing): { fen: number; yuan: string; currency: 'CNY' } {
  const fen = quotaToFen(quota, quotaPerUsd, rateMicros(cny));
  return { fen, yuan: fenToYuanString(fen), currency: 'CNY' };
}
