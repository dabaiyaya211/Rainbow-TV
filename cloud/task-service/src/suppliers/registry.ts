import type { Config } from '../config.ts';
import { TokenFreeAdapter } from './tokenfree.ts';
import type { SupplierAdapter } from './types.ts';

/** Build one adapter per configured supplier. New suppliers: add a `case` here. */
export function buildSuppliers(cfg: Config): Map<string, SupplierAdapter> {
  const out = new Map<string, SupplierAdapter>();
  for (const s of cfg.suppliers) {
    switch (s.kind) {
      case 'tokenfree':
        out.set(s.id, new TokenFreeAdapter({
          id: s.id, baseUrl: s.baseUrl, apiKey: s.apiKey,
          submitTimeoutMs: cfg.submitTimeoutMs, requestTimeoutMs: cfg.requestTimeoutMs,
          downloadTimeoutMs: cfg.downloadTimeoutMs, maxVideoBytes: cfg.maxVideoBytes,
        }));
        break;
      default:
        throw new Error(`unknown supplier kind ${(s as { kind: string }).kind}`);
    }
  }
  return out;
}
