// Rainbow (RAI-18): the upstream price pages were read through the private, UNLICENSED
// `@powerformer/prism-client` SDK, which cannot ship in Rainbow-TV. The SDK is removed; this
// stand-in keeps the same call shape but never makes a request, so the callers (go-pricing.ts,
// pricing-cms.ts) fall back to their built-in "no remote pricing" results. The price page itself is
// hidden in Rainbow mode (`pricingPageEnabled`); online pricing comes back with M4 on our own backend.
export function pricingClient(_environment: 'dev' | 'prod') {
  return {
    async resource<T>(_id: string, _options: { locale: string; parse: (raw: unknown) => T }): Promise<{ data: T; meta: { version: string | null; schemaVersion: number | null } }> {
      throw new Error('Remote pricing resources are not available in Rainbow-TV');
    },
  };
}
