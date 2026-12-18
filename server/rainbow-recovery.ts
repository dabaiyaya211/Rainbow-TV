// Rainbow: resume unfinished Rainbow video orders after the app restarts (RAI-4).
//
// Rainbow API v1 §6: on startup the client continues every unfinished task and
// fetches finished videos. Each pending order is read with the existing order
// recovery (status read + download only, never a new submission). Once an order
// is saved on this computer, the backend copy is deleted (§5 "成片取回"): a few
// seconds after every download, and again in each periodic pass as a fallback.
import type { ProjectMetadata } from '../shared/types.ts';
import { currentRainbowAccountHash, deleteRainbowContent, isRainbowAccountEnabled, onRainbowVideoDownloaded } from './providers/rainbow-account.ts';

interface Store { listProjects(): Promise<ProjectMetadata[]> }
interface Executor { recoverVideoOrder(projectId: string, orderId: string): Promise<unknown> }

/** The backend keeps finished videos for 72 hours; older copies are already gone. */
const CONTENT_RETENTION_MS = 72 * 3600_000;

export async function sweepRainbowOrders(store: Store, executor: Executor, cleaned: Set<string>) {
  const hash = await currentRainbowAccountHash().catch(() => undefined);
  if (!hash) return { recovered: 0, cleaned: 0 };
  let recovered = 0;
  let deleted = 0;
  // 1. Finish unfinished orders ('succeeded' = paid, but the video is not on this computer yet).
  for (const project of await store.listProjects()) {
    for (const order of project.videoOrders ?? []) {
      if (order.accountHash !== hash || (order.status !== 'pending' && order.status !== 'succeeded')) continue;
      await executor.recoverVideoOrder(project.id, order.id).then(() => { recovered += 1; }, () => undefined);
    }
  }
  // 2. Read the orders again, so videos saved in step 1 are cleaned up in the same pass.
  for (const project of await store.listProjects()) {
    for (const order of project.videoOrders ?? []) {
      if (order.accountHash !== hash || order.status !== 'saved' || cleaned.has(order.taskId)) continue;
      const age = Date.now() - Date.parse(order.take?.createdAt ?? '');
      if (Number.isFinite(age) && age > CONTENT_RETENTION_MS) { cleaned.add(order.taskId); continue; }
      if (await deleteRainbowContent(order.taskId)) { cleaned.add(order.taskId); deleted += 1; }
    }
  }
  return { recovered, cleaned: deleted };
}

/** Sweep shortly after start, then every minute while the app runs. Returns a stop function. */
export function startRainbowRecovery(store: Store, executor: Executor): () => void {
  if (!isRainbowAccountEnabled()) return () => undefined;
  const cleaned = new Set<string>();
  let running = false;
  let again = false;
  const run = () => {
    if (running) { again = true; return; }
    running = true;
    sweepRainbowOrders(store, executor, cleaned).catch(() => undefined).finally(() => {
      running = false;
      if (again) { again = false; run(); }
    });
  };
  const first = setTimeout(run, Number(process.env.RAINBOW_RECOVERY_DELAY_MS) || 3_000);
  const every = setInterval(run, Number(process.env.RAINBOW_RECOVERY_INTERVAL_MS) || 60_000);
  first.unref();
  every.unref();
  // A video was just downloaded: the app saves it within moments, then the backend copy can go.
  const soon = new Set<NodeJS.Timeout>();
  const cleanupDelay = Number(process.env.RAINBOW_CLEANUP_DELAY_MS) || 3_000;
  const unsubscribe = onRainbowVideoDownloaded(() => {
    for (const ms of [cleanupDelay, cleanupDelay * 5]) {
      const t = setTimeout(() => { soon.delete(t); run(); }, ms);
      t.unref();
      soon.add(t);
    }
  });
  return () => {
    clearTimeout(first); clearInterval(every); unsubscribe();
    for (const t of soon) clearTimeout(t);
  };
}
