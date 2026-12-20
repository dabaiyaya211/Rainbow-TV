// Rainbow (M1-B, RAI-13): the official price / model-catalog CMS client used the private,
// UNLICENSED package @powerformer/prism-client. That package is no longer shipped.
// Price pages and online top-up come back with M4 and will read Rainbow's own backend.
// Until then every read fails, and callers fall back to their bundled defaults (they already
// handle a failed read that way).
export interface PricingResourceClient {
  resource<T>(id: string, options: { locale: string; parse: (raw: unknown) => T }): Promise<{ data: T; meta: { version: string | null; schemaVersion?: number | null } }>;
}

export function pricingClient(_environment: 'dev' | 'prod'): PricingResourceClient {
  return {
    async resource() {
      throw new Error('Online pricing is not available in this build.');
    },
  };
}
