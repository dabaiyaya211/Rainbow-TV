// Model catalog = what the suppliers say they offer (live GET /v1/models),
// joined with our pricing file (what it costs us, what we charge, documented
// limits, and whether we have taken a model off sale).
//
// The supplier list is cached for catalogTtlMs; the pricing file is joined on
// every read, so hiding a model or changing a price applies immediately.
import type { Pricing } from './config.ts';
import type { SupplierAdapter, UpstreamModel } from './suppliers/types.ts';

export interface CatalogModel {
  /** Public id: "<supplier>/<model>". */
  id: string;
  supplier: string;
  model: string;
  minSeconds?: number;
  maxSeconds?: number;
  resolutions?: string[];
  /** Fixed durations, when the model does not take any value in min..max. */
  allowedSeconds?: number[];
  /** Quality tiers, lowest first; ["standard"] when the supplier has none. */
  qualities: string[];
  ratios?: string[];
  /** Reference inputs the model accepts (reference_images, input_reference, last_frame). */
  inputs: string[];
  displayName: string;
  /** What a client should send when the customer has not chosen: 5 s (or the nearest allowed), lowest quality, lowest resolution. */
  defaults: { seconds: number; resolution: string | null; quality: string };
  available: boolean;
  unavailableReason?: string;
  /** Taken off sale in the pricing file: not listed to customers, no new tasks. */
  hidden: boolean;
  /** Set when this supplier model id is an old name for another model; implies hidden. */
  aliasOf?: string;
  /** Customer price in New API quota units per second (integer). */
  priceQuotaPerSecond: number;
  priceUsdPerSecond: number;
  /** Our purchase cost, micro-USD per second (integer). Internal only. */
  costUsdMicrosPerSecond: number;
}

export interface SupplierCatalogState {
  supplier: string;
  fetchedAt: number | null;
  error: string | null;
}

interface CachedSupplier extends SupplierCatalogState { upstream: UpstreamModel[] }

export class Catalog {
  private state = new Map<string, CachedSupplier>();
  private inflight = new Map<string, Promise<void>>();

  private readonly suppliers: Map<string, SupplierAdapter>;
  /** Current pricing (re-read from the file when it changes). */
  readonly pricing: () => Pricing;
  private readonly ttlMs: number;

  constructor(suppliers: Map<string, SupplierAdapter>, pricing: () => Pricing, ttlMs: number) {
    this.suppliers = suppliers;
    this.pricing = pricing;
    this.ttlMs = ttlMs;
  }

  private async refreshSupplier(id: string, adapter: SupplierAdapter): Promise<void> {
    const prev = this.state.get(id);
    try {
      const upstream = await adapter.listModels();
      this.state.set(id, { supplier: id, fetchedAt: Date.now(), error: null, upstream });
    } catch (err) {
      // Keep serving the last good list if we have one.
      this.state.set(id, { supplier: id, fetchedAt: prev?.fetchedAt ?? null, error: (err as Error).message, upstream: prev?.upstream ?? [] });
    }
  }

  private join(supplier: string, m: UpstreamModel, pricing: Pricing): CatalogModel {
    const key = `${supplier}/${m.id}`;
    const p = pricing.models[key] ?? {};
    const cost = p.cost_usd_per_second ?? m.costUsdPerSecond;
    const price = p.price_usd_per_second ?? (cost !== undefined ? cost * pricing.default_markup : undefined);
    const base = {
      id: key, supplier, model: m.id, hidden: p.hidden === true || !!p.alias_of,
      ...(p.alias_of ? { aliasOf: p.alias_of } : {}),
      // Our file can narrow or fill in limits the supplier does not report.
      minSeconds: p.min_seconds ?? m.minSeconds,
      maxSeconds: p.max_seconds ?? m.maxSeconds,
      resolutions: sortResolutions(p.resolutions ?? m.resolutions),
      ...(p.allowed_seconds?.length ? { allowedSeconds: [...p.allowed_seconds].sort((a, b) => a - b) } : {}),
      qualities: p.qualities?.length ? p.qualities : ['standard'],
      ...(p.ratios?.length ? { ratios: p.ratios } : {}),
      inputs: p.inputs ?? ['reference_images', 'input_reference'],
      displayName: p.display_name ?? m.displayName ?? m.id,
    };
    const withDefaults = { ...base, defaults: defaultsFor(base) };
    if (base.hidden) {
      return { ...withDefaults, available: false, unavailableReason: base.aliasOf ? 'alias' : 'hidden', priceQuotaPerSecond: 0, priceUsdPerSecond: 0, costUsdMicrosPerSecond: 0 };
    }
    if (cost === undefined || price === undefined) {
      return { ...withDefaults, available: false, unavailableReason: 'no_price_configured', priceQuotaPerSecond: 0, priceUsdPerSecond: 0, costUsdMicrosPerSecond: 0 };
    }
    return {
      ...withDefaults, available: true,
      priceUsdPerSecond: price,
      priceQuotaPerSecond: Math.round(price * pricing.quota_per_usd),
      costUsdMicrosPerSecond: Math.round(cost * 1_000_000),
    };
  }

  async refresh(force = false): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const [id, adapter] of this.suppliers) {
      const st = this.state.get(id);
      const fresh = st?.fetchedAt && !st.error && Date.now() - st.fetchedAt < this.ttlMs;
      if (fresh && !force) continue;
      let p = this.inflight.get(id);
      if (!p) {
        p = this.refreshSupplier(id, adapter).finally(() => this.inflight.delete(id));
        this.inflight.set(id, p);
      }
      jobs.push(p);
    }
    await Promise.all(jobs);
  }

  /**
   * Customer view lists only models that are on sale: hidden models, aliases and
   * models with no configured price are left out, so a model the supplier adds
   * later stays invisible until we price it. The admin view (includeHidden) shows
   * everything with the reason.
   */
  async list(o: { includeHidden?: boolean } = {}): Promise<{ models: CatalogModel[]; suppliers: SupplierCatalogState[] }> {
    await this.refresh();
    const pricing = this.pricing();
    const models: CatalogModel[] = [];
    const suppliers: SupplierCatalogState[] = [];
    for (const st of this.state.values()) {
      for (const m of st.upstream) {
        const joined = this.join(st.supplier, m, pricing);
        if (o.includeHidden || joined.available) models.push(joined);
      }
      suppliers.push({ supplier: st.supplier, fetchedAt: st.fetchedAt, error: st.error });
    }
    return { models, suppliers };
  }

  /** Accepts "<supplier>/<model>" or a bare model id when exactly one supplier offers it. Hidden, alias and unpriced models resolve as unknown. */
  async resolve(requested: string): Promise<CatalogModel | { error: string }> {
    const { models } = await this.list();
    const exact = models.find((m) => m.id === requested);
    if (exact) return exact;
    const bare = models.filter((m) => m.model === requested);
    if (bare.length === 1) return bare[0];
    if (bare.length > 1) return { error: `model "${requested}" is offered by several suppliers; use one of ${bare.map((m) => m.id).join(', ')}` };
    return { error: `unknown model "${requested}"` };
  }
}

/** Phase-0 default length (boss, 2026-12-18): 5 seconds, or the nearest length the model allows. */
export const DEFAULT_SECONDS = 5;

const resolutionRank = (r: string): number => {
  const m = /(\d+)\s*p$/i.exec(r) ?? /x\s*(\d+)$/i.exec(r);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};

/** Lowest first ("480p" before "720p" before "1080p"); unknown labels keep their order at the end. */
export function sortResolutions(list: string[] | undefined): string[] | undefined {
  if (!list) return undefined;
  return list.map((r, i) => ({ r, i })).sort((a, b) => resolutionRank(a.r) - resolutionRank(b.r) || a.i - b.i).map((x) => x.r);
}

export function defaultsFor(m: { minSeconds?: number; maxSeconds?: number; allowedSeconds?: number[]; resolutions?: string[]; qualities: string[] }): CatalogModel['defaults'] {
  let seconds = DEFAULT_SECONDS;
  if (m.allowedSeconds?.length) {
    seconds = m.allowedSeconds.reduce((best, s) => (Math.abs(s - DEFAULT_SECONDS) < Math.abs(best - DEFAULT_SECONDS) ? s : best), m.allowedSeconds[0]);
  } else {
    if (m.minSeconds !== undefined) seconds = Math.max(seconds, m.minSeconds);
    if (m.maxSeconds !== undefined) seconds = Math.min(seconds, m.maxSeconds);
  }
  return { seconds, resolution: m.resolutions?.[0] ?? null, quality: m.qualities[0] };
}
