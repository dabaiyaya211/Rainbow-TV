import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type TaskStatus =
  | 'created'          // row exists, balance not yet held
  | 'submitting'       // hold applied, upstream POST in flight
  | 'submit_unknown'   // POST outcome unknown (timeout/5xx/reset). Never re-sent automatically.
  | 'queued'
  | 'running'
  | 'downloading'
  | 'settling'         // final outcome known, wallet refund not yet applied
  | 'succeeded'
  | 'failed'
  | 'needs_review';    // automation stopped; an operator must decide (hold is kept)

export const ACTIVE_POLL_STATUSES: TaskStatus[] = ['queued', 'running'];

export interface TaskRow {
  id: string;
  account_id: string;
  client_request_id: string;
  request_hash: string;
  supplier: string;
  model: string;
  request_json: string;
  status: TaskStatus;
  final_status: string | null;
  upstream_id: string | null;
  upstream_status: string | null;
  requested_seconds: number;
  actual_seconds: number | null;
  billed_seconds: number | null;
  price_quota_per_second: number;
  cost_usd_micros_per_second: number;
  hold_quota: number;
  charged_quota: number;
  released_quota: number;
  cost_usd_micros: number;
  error_code: string | null;
  error_message: string | null;
  review_reason: string | null;
  poll_count: number;
  consecutive_poll_errors: number;
  poll_interval_ms: number;
  next_poll_at: number | null;
  download_attempts: number;
  deadline_at: number;
  submit_started_at: number | null;
  video_path: string | null;
  video_sha256: string | null;
  video_bytes: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export type LedgerType = 'hold' | 'capture' | 'release';
export type WalletStatus = 'pending' | 'in_flight' | 'applied' | 'failed' | 'unknown' | 'none';

export interface LedgerRow {
  id: number;
  task_id: string;
  account_id: string;
  type: LedgerType;
  amount_quota: number;
  seconds: number | null;
  cost_usd_micros: number;
  wallet_status: WalletStatus;
  wallet_error: string | null;
  note: string | null;
  created_at: number;
  updated_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  supplier TEXT NOT NULL,
  model TEXT NOT NULL,
  request_json TEXT NOT NULL,
  status TEXT NOT NULL,
  final_status TEXT,
  upstream_id TEXT,
  upstream_status TEXT,
  requested_seconds REAL NOT NULL,
  actual_seconds REAL,
  billed_seconds REAL,
  price_quota_per_second INTEGER NOT NULL,
  cost_usd_micros_per_second INTEGER NOT NULL,
  hold_quota INTEGER NOT NULL DEFAULT 0,
  charged_quota INTEGER NOT NULL DEFAULT 0,
  released_quota INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  review_reason TEXT,
  poll_count INTEGER NOT NULL DEFAULT 0,
  consecutive_poll_errors INTEGER NOT NULL DEFAULT 0,
  poll_interval_ms INTEGER NOT NULL DEFAULT 0,
  next_poll_at INTEGER,
  download_attempts INTEGER NOT NULL DEFAULT 0,
  deadline_at INTEGER NOT NULL,
  submit_started_at INTEGER,
  video_path TEXT,
  video_sha256 TEXT,
  video_bytes INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  UNIQUE (account_id, client_request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_upstream ON tasks (supplier, upstream_id) WHERE upstream_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_status_next ON tasks (status, next_poll_at);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  account_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('hold','capture','release')),
  amount_quota INTEGER NOT NULL CHECK (amount_quota >= 0),
  seconds REAL,
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,
  wallet_status TEXT NOT NULL,
  wallet_error TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_task ON ledger (task_id);
CREATE INDEX IF NOT EXISTS ledger_account ON ledger (account_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS events_task ON events (task_id);

CREATE TABLE IF NOT EXISTS local_wallets (
  account_id TEXT PRIMARY KEY,
  balance_quota INTEGER NOT NULL
);
`;

export class Store {
  readonly db: DatabaseSync;
  readonly videoDir: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.videoDir = join(dataDir, 'videos');
    mkdirSync(this.videoDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'tasks.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
  }

  close(): void { this.db.close(); }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getTask(id: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  }
  getTaskForAccount(accountId: string, id: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ? AND account_id = ?').get(id, accountId) as TaskRow | undefined;
  }
  findByClientRequest(accountId: string, clientRequestId: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE account_id = ? AND client_request_id = ?')
      .get(accountId, clientRequestId) as TaskRow | undefined;
  }
  insertTask(row: Omit<TaskRow, 'final_status' | 'upstream_id' | 'upstream_status' | 'actual_seconds' | 'billed_seconds'
    | 'hold_quota' | 'charged_quota' | 'released_quota' | 'cost_usd_micros' | 'error_code' | 'error_message' | 'review_reason'
    | 'poll_count' | 'consecutive_poll_errors' | 'poll_interval_ms' | 'next_poll_at' | 'download_attempts' | 'submit_started_at'
    | 'video_path' | 'video_sha256' | 'video_bytes' | 'completed_at'>): void {
    this.db.prepare(`INSERT INTO tasks (id, account_id, client_request_id, request_hash, supplier, model, request_json, status,
      requested_seconds, price_quota_per_second, cost_usd_micros_per_second, deadline_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.id, row.account_id, row.client_request_id, row.request_hash, row.supplier, row.model, row.request_json, row.status,
      row.requested_seconds, row.price_quota_per_second, row.cost_usd_micros_per_second, row.deadline_at, row.created_at, row.updated_at,
    );
  }
  updateTask(id: string, patch: Partial<TaskRow>): void {
    const keys = Object.keys(patch).filter((k) => k !== 'id');
    if (keys.length === 0) return;
    const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
    const values = keys.map((k) => (patch as Record<string, unknown>)[k] as never);
    this.db.prepare(`UPDATE tasks SET ${sets} WHERE id = ?`).run(...values, Date.now(), id);
  }
  tasksDueForPoll(now: number, limit: number): TaskRow[] {
    return this.db.prepare(`SELECT * FROM tasks WHERE status IN ('queued','running') AND next_poll_at <= ? ORDER BY next_poll_at LIMIT ?`)
      .all(now, limit) as unknown as TaskRow[];
  }
  tasksWithStatus(statuses: TaskStatus[], limit = 500): TaskRow[] {
    const q = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM tasks WHERE status IN (${q}) ORDER BY created_at LIMIT ?`)
      .all(...statuses, limit) as unknown as TaskRow[];
  }
  listTasks(limit = 200): TaskRow[] {
    return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as TaskRow[];
  }

  addLedger(e: Omit<LedgerRow, 'id' | 'created_at' | 'updated_at' | 'wallet_error'>): number {
    const now = Date.now();
    const r = this.db.prepare(`INSERT INTO ledger (task_id, account_id, type, amount_quota, seconds, cost_usd_micros, wallet_status, note, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(e.task_id, e.account_id, e.type, e.amount_quota, e.seconds, e.cost_usd_micros, e.wallet_status, e.note, now, now);
    return Number(r.lastInsertRowid);
  }
  setLedgerWallet(id: number, status: WalletStatus, error: string | null = null): void {
    this.db.prepare('UPDATE ledger SET wallet_status = ?, wallet_error = ?, updated_at = ? WHERE id = ?').run(status, error, Date.now(), id);
  }
  /** Compare-and-set on wallet_status; true if this caller won the row. */
  claimLedger(id: number, from: WalletStatus, to: WalletStatus): boolean {
    const r = this.db.prepare('UPDATE ledger SET wallet_status = ?, updated_at = ? WHERE id = ? AND wallet_status = ?').run(to, Date.now(), id, from);
    return Number(r.changes) === 1;
  }
  getLedger(id: number): LedgerRow | undefined {
    return this.db.prepare('SELECT * FROM ledger WHERE id = ?').get(id) as LedgerRow | undefined;
  }
  ledgerForTask(taskId: string): LedgerRow[] {
    return this.db.prepare('SELECT * FROM ledger WHERE task_id = ? ORDER BY id').all(taskId) as unknown as LedgerRow[];
  }
  allLedger(): LedgerRow[] {
    return this.db.prepare('SELECT * FROM ledger ORDER BY id').all() as unknown as LedgerRow[];
  }

  event(taskId: string, kind: string, detail?: unknown): void {
    this.db.prepare('INSERT INTO events (task_id, at, kind, detail) VALUES (?,?,?,?)')
      .run(taskId, Date.now(), kind, detail === undefined ? null : JSON.stringify(detail));
  }
  eventsForTask(taskId: string): { at: number; kind: string; detail: unknown }[] {
    const rows = this.db.prepare('SELECT at, kind, detail FROM events WHERE task_id = ? ORDER BY id').all(taskId) as { at: number; kind: string; detail: string | null }[];
    return rows.map((r) => ({ at: r.at, kind: r.kind, detail: r.detail ? JSON.parse(r.detail) : null }));
  }
}
