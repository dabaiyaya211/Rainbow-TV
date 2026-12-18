// Contract every upstream supplier adapter implements. Adding a supplier means
// adding one file that implements SupplierAdapter and registering it in
// registry.ts — nothing else in the service (ledger, polling, API) changes.

export interface UpstreamModel {
  /** Supplier's own model id, e.g. "seedance-2.5". */
  id: string;
  minSeconds?: number;
  maxSeconds?: number;
  resolutions?: string[];
  displayName?: string;
  /** Purchase cost if the supplier publishes it in its catalog. */
  costUsdPerSecond?: number;
}

export interface GenerationRequest {
  model: string;
  prompt: string;
  duration: number;
  resolution: string;
  /** Our quality tier. Adapters forward it only if the supplier has such a parameter. */
  quality?: string;
  ratio?: string;
  reference_images?: string[];
  reference_videos?: string[];
  reference_audios?: string[];
  input_reference?: string;
  last_frame?: string;
}

export type SubmitResult =
  /** Supplier accepted and gave us its task id. */
  | { kind: 'accepted'; upstreamId: string; pollAfterMs?: number }
  /** Supplier definitely did NOT create a task (4xx, connection refused). Safe to refund. */
  | { kind: 'rejected'; httpStatus?: number; code: string; message: string }
  /** We cannot tell whether a task was created (timeout, 5xx, reset). Never resend automatically. */
  | { kind: 'unknown'; reason: string };

export type PollResult =
  | { kind: 'queued' | 'running'; upstreamStatus: string; progress?: number }
  | { kind: 'succeeded'; upstreamStatus: string; actualSeconds?: number; raw?: unknown }
  /**
   * The supplier gave up. chargedSeconds / chargedUsd: what the supplier says it
   * billed us for this failed task (0 = nothing). Leave both undefined when the
   * supplier does not say; the per-supplier failure rule decides what happens.
   */
  | { kind: 'failed'; upstreamStatus: string; code: string; message: string; chargedSeconds?: number; chargedUsd?: number; raw?: unknown }
  /** Could not get an answer this time (429/5xx/timeout/404). Keep asking about the SAME id. */
  | { kind: 'transient'; httpStatus?: number; retryAfterMs?: number; reason: string };

export type DownloadResult =
  | { ok: true; bytes: number; sha256: string; contentType: string | null }
  | { ok: false; transient: boolean; httpStatus?: number; reason: string };

export interface SupplierAdapter {
  readonly id: string;
  readonly displayName: string;
  /** Live catalog from the supplier (GET /v1/models or equivalent). */
  listModels(): Promise<UpstreamModel[]>;
  submit(req: GenerationRequest, ctx: { taskId: string }): Promise<SubmitResult>;
  poll(upstreamId: string): Promise<PollResult>;
  /** Supplier account balance, if the supplier exposes it (for billing reconciliation). Free, read-only. */
  usage?(): Promise<{ balanceUsd: number | null; raw: unknown }>;
  /** Stream the finished video to destPath. */
  download(upstreamId: string, destPath: string): Promise<DownloadResult>;
}

/** Parse Retry-After (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - now);
  return undefined;
}
