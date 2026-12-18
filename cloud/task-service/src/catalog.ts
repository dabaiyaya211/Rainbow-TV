// Model catalog = what the suppliers say they offer (live GET /v1/models),
// joined with our pricing file (what it costs us / what we charge).
import type { Pricing } from './config.ts';
import type { SupplierAdapter } from './suppliers/types.ts';

export interface CatalogModel {
  /** Public id: "<supplier>/<model>". */
  id: string;
  supplier: string;
  model: string;
  minSeconds?: number;
  maxSeconds?: number;
  resolutions?: string[];
  available: boolean;
  unavailableReason?: string;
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
  models: CatalogModel[];
}

export class Catalog {
  private state = new Map<string, SupplierCatalogState>();
  private inflight = new Map<string, Promise<void>>();

  private readonly suppliers: Map<string, SupplierAdapter>;
  private readonly pricing: Pricing;
  private readonly ttlMs: number;

  constructor(suppliers: Map<string, SupplierAdapter>, pricing: Pricing, ttlMs: number) {
    this.suppliers = suppliers;
    this.pricing = pricing;
    this.ttlMs = ttlMs;
  }

  private async refreshSupplier(id: string, adapter: SupplierAdapter): Promise<void> {
    const prev = this.state.get(id);
    try {
      const upstream = await adapter.listModels();
      const models = upstream.map((m): CatalogModel => {
        const key = `${id}/${m.id}`;
        const p = this.pricing.models[key] ?? {};
        const cost = p.cost_usd_per_second ?? m.costUsdPerSecond;
        const price = p.price_usd_per_second ?? (cost !== undefined ? cost * this.pricing.default_markup : undefined);
        const base = { id: key, supplier: id, model: m.id, minSeconds: m.minSeconds, maxSeconds: m.maxSeconds, resolutions: m.resolutions };
        if (cost === undefined || price === undefined) {
          return { ...base, available: false, unavailableReason: 'no_price_configured', priceQuotaPerSecond: 0, priceUsdPerSecond: 0, costUsdMicrosPerSecond: 0 };
        }
        return {
          ...base, available: true,
          priceUsdPerSecond: price,
          priceQuotaPerSecond: Math.round(price * this.pricing.quota_per_usd),
          costUsdMicrosPerSecond: Math.round(cost * 1_000_000),
        };
      });
      this.state.set(id, { supplier: id, fetchedAt: Date.now(), error: null, models });
    } catch (err) {
      // Keep serving the last good list if we have one.
      this.state.set(id, { supplier: id, fetchedAt: prev?.fetchedAt ?? null, error: (err as Error).message, models: prev?.models ?? [] });
    }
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

  async list(): Promise<{ models: CatalogModel[]; suppliers: Omit<SupplierCatalogState, 'models'>[] }> {
    await this.refresh();
    const models: CatalogModel[] = [];
    const suppliers: Omit<SupplierCatalogState, 'models'>[] = [];
    for (const st of this.state.values()) {
      models.push(...st.models);
      suppliers.push({ supplier: st.supplier, fetchedAt: st.fetchedAt, error: st.error });
    }
    return { models, suppliers };
  }

  /** Accepts "<supplier>/<model>" or a bare model id when exactly one supplier offers it. */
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
