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
  /** When the finished video was removed from our disk (client confirmed it saved it, or retention ran out). */
  video_deleted_at: number | null;
  /** Last progress the supplier reported (0-100), if any. */
  progress: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface AssetRow {
  id: string;
  account_id: string;
  kind: string;
  content_type: string;
  bytes: number;
  sha256: string;
  path: string;
  filename: string | null;
  created_at: number;
  expires_at: number;
  first_used_at: number | null;
  deleted_at: number | null;
  delete_reason: string | null;
  fetch_count: number;
  last_fetch_at: number | null;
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

export interface GiftGrantRow {
  account_id: string;
  amount_quota: number;
  remaining_quota: number;
  granted_at: number;
  note: string | null;
}

export type TextRequestStatus =
  | 'created'      // row exists, nothing charged yet
  | 'calling'      // wallet hold applied (if needed), upstream request in flight
  | 'succeeded'
  | 'failed'       // upstream failed or was rejected; holds released
  | 'needs_review';// outcome unknown (timeout mid-stream etc.); operator decides

export interface TextRequestRow {
  id: string;
  account_id: string;
  client_request_id: string;
  request_hash: string;
  tier: string;
  upstream_model: string;
  request_json: string;
  status: TextRequestStatus;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  charge_quota: number | null;
  gift_quota: number | null;
  wallet_quota: number | null;
  hold_quota: number;
  gift_hold_quota: number;
  wallet_status: WalletStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: number;
  completed_at: number | null;
}

export interface TextLedgerRow {
  id: number;
  request_id: string;
  account_id: string;
  /** 'gift' = consumed gift quota (no wallet movement), others mirror LedgerType. */
  type: LedgerType | 'gift';
  amount_quota: number;
  cost_usd_micros: number;
  wallet_status: WalletStatus;
  note: string | null;
  created_at: number;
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

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  path TEXT NOT NULL,
  filename TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  first_used_at INTEGER,
  deleted_at INTEGER,
  delete_reason TEXT,
  fetch_count INTEGER NOT NULL DEFAULT 0,
  last_fetch_at INTEGER
);
CREATE INDEX IF NOT EXISTS assets_account ON assets (account_id);

CREATE TABLE IF NOT EXISTS task_assets (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  asset_id TEXT NOT NULL REFERENCES assets(id),
  field TEXT NOT NULL,
  PRIMARY KEY (task_id, asset_id, field)
);
CREATE INDEX IF NOT EXISTS task_assets_asset ON task_assets (asset_id);

CREATE TABLE IF NOT EXISTS sessions (
  token_sha256 TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

-- Redeem codes (M4-A). Only the SHA-256 of a code is stored; the code itself is shown once, when the batch is made.
CREATE TABLE IF NOT EXISTS redeem_batches (
  id TEXT PRIMARY KEY,
  note TEXT,
  face_cny_fen INTEGER NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS redeem_codes (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES redeem_batches(id),
  code_sha256 TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  face_cny_fen INTEGER NOT NULL CHECK (face_cny_fen > 0),
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unused','redeemed','void')),
  account_id TEXT,
  redeemed_at INTEGER,
  topup_id INTEGER,
  void_reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS redeem_codes_batch ON redeem_codes (batch_id);
CREATE INDEX IF NOT EXISTS redeem_codes_account ON redeem_codes (account_id);

-- Every top-up of a customer balance: one row per redemption, with the rate it was converted at.
CREATE TABLE IF NOT EXISTS topups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('redeem')),
  code_id TEXT REFERENCES redeem_codes(id),
  face_cny_fen INTEGER NOT NULL CHECK (face_cny_fen > 0),
  amount_quota INTEGER NOT NULL CHECK (amount_quota > 0),
  quota_per_usd INTEGER NOT NULL,
  cny_per_usd_micros INTEGER NOT NULL,
  pricing_version TEXT NOT NULL,
  wallet_status TEXT NOT NULL,
  wallet_error TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS topups_account ON topups (account_id);

-- Failed redeem attempts, for rate limiting (kept in the database so a restart does not reset the limit).
CREATE TABLE IF NOT EXISTS redeem_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS redeem_attempts_account ON redeem_attempts (account_id, at);
CREATE INDEX IF NOT EXISTS redeem_attempts_source ON redeem_attempts (source, at);

CREATE TABLE IF NOT EXISTS local_wallets (
  account_id TEXT PRIMARY KEY,
  balance_quota INTEGER NOT NULL
);

-- One-time sign-up gift for text AI: one row per account, created lazily on first text use.
CREATE TABLE IF NOT EXISTS gift_grants (
  account_id TEXT PRIMARY KEY,
  amount_quota INTEGER NOT NULL,
  remaining_quota INTEGER NOT NULL,
  granted_at INTEGER NOT NULL,
  note TEXT
);

-- Text AI chat requests: the metering + billing record for POST /api/text/chat.
CREATE TABLE IF NOT EXISTS text_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  tier TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  request_json TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  charge_quota INTEGER,
  gift_quota INTEGER,
  wallet_quota INTEGER,
  hold_quota INTEGER NOT NULL DEFAULT 0,
  gift_hold_quota INTEGER NOT NULL DEFAULT 0,
  wallet_status TEXT NOT NULL DEFAULT 'none',
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_text_requests_crid ON text_requests(account_id, client_request_id);
CREATE INDEX IF NOT EXISTS idx_text_requests_account ON text_requests(account_id, id);

-- Text billing audit rows (hold / capture / release / gift), parallel to the video ledger.
CREATE TABLE IF NOT EXISTS text_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES text_requests(id),
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  amount_quota INTEGER NOT NULL,
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,
  wallet_status TEXT NOT NULL DEFAULT 'none',
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_text_ledger_request ON text_ledger(request_id, id);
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
    // Columns added after M0-B (existing databases are upgraded in place).
    const cols = new Set((this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('video_deleted_at')) this.db.exec('ALTER TABLE tasks ADD COLUMN video_deleted_at INTEGER');
    if (!cols.has('progress')) this.db.exec('ALTER TABLE tasks ADD COLUMN progress REAL');
    const tcols = new Set((this.db.prepare('PRAGMA table_info(text_requests)').all() as { name: string }[]).map((c) => c.name));
    if (!tcols.has('gift_hold_quota')) this.db.exec('ALTER TABLE text_requests ADD COLUMN gift_hold_quota INTEGER NOT NULL DEFAULT 0');
    this.assetDir = join(dataDir, 'assets');
    mkdirSync(this.assetDir, { recursive: true });
  }

  readonly assetDir: string;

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
    | 'video_path' | 'video_sha256' | 'video_bytes' | 'completed_at' | 'video_deleted_at' | 'progress'>): void {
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
  listTasksForAccount(accountId: string, o: { active?: boolean; clientRequestId?: string; limit: number }): TaskRow[] {
    const where = ['account_id = ?'];
    const args: (string | number)[] = [accountId];
    if (o.clientRequestId) { where.push('client_request_id = ?'); args.push(o.clientRequestId); }
    // "active" = what a client that was closed must pick up again: not finished yet,
    // or finished successfully with a video still waiting to be saved.
    if (o.active) where.push(`(status NOT IN ('succeeded','failed') OR (status = 'succeeded' AND video_path IS NOT NULL AND video_deleted_at IS NULL))`);
    return this.db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...args, o.limit) as unknown as TaskRow[];
  }
  /** Succeeded tasks whose video is still on disk and older than the cutoff. */
  videosToExpire(completedBefore: number): TaskRow[] {
    return this.db.prepare(`SELECT * FROM tasks WHERE status = 'succeeded' AND video_path IS NOT NULL AND video_deleted_at IS NULL AND completed_at < ?`).all(completedBefore) as unknown as TaskRow[];
  }

  // ---------- assets (素材中转) ----------
  insertAsset(a: Omit<AssetRow, 'first_used_at' | 'deleted_at' | 'delete_reason' | 'fetch_count' | 'last_fetch_at'>): void {
    this.db.prepare(`INSERT INTO assets (id, account_id, kind, content_type, bytes, sha256, path, filename, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(a.id, a.account_id, a.kind, a.content_type, a.bytes, a.sha256, a.path, a.filename, a.created_at, a.expires_at);
  }
  getAsset(id: string): AssetRow | undefined {
    return this.db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as AssetRow | undefined;
  }
  updateAsset(id: string, patch: Partial<AssetRow>): void {
    const keys = Object.keys(patch).filter((k) => k !== 'id');
    if (keys.length === 0) return;
    this.db.prepare(`UPDATE assets SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => (patch as Record<string, unknown>)[k] as never), id);
  }
  noteAssetFetch(id: string): void {
    this.db.prepare('UPDATE assets SET fetch_count = fetch_count + 1, last_fetch_at = ? WHERE id = ?').run(Date.now(), id);
  }
  linkAsset(taskId: string, assetId: string, field: string): void {
    this.db.prepare('INSERT OR IGNORE INTO task_assets (task_id, asset_id, field) VALUES (?,?,?)').run(taskId, assetId, field);
    this.db.prepare('UPDATE assets SET first_used_at = COALESCE(first_used_at, ?) WHERE id = ?').run(Date.now(), assetId);
  }
  assetsForTask(taskId: string): (AssetRow & { field: string })[] {
    return this.db.prepare('SELECT a.*, ta.field FROM task_assets ta JOIN assets a ON a.id = ta.asset_id WHERE ta.task_id = ? ORDER BY a.created_at').all(taskId) as unknown as (AssetRow & { field: string })[];
  }
  /** Number of unfinished tasks that still need this asset. */
  activeUsesOfAsset(assetId: string): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM task_assets ta JOIN tasks t ON t.id = ta.task_id WHERE ta.asset_id = ? AND t.status NOT IN ('succeeded','failed')`).get(assetId) as { n: number };
    return Number(r.n);
  }
  /** Assets that can go: used and no longer needed by any unfinished task, or never used and past their expiry. */
  assetsToDelete(now: number): AssetRow[] {
    return this.db.prepare(`SELECT a.* FROM assets a WHERE a.deleted_at IS NULL AND (a.first_used_at IS NOT NULL OR a.expires_at < ?)
      AND NOT EXISTS (SELECT 1 FROM task_assets ta JOIN tasks t ON t.id = ta.task_id WHERE ta.asset_id = a.id AND t.status NOT IN ('succeeded','failed'))`).all(now) as unknown as AssetRow[];
  }
  listAssets(limit = 200): AssetRow[] {
    return this.db.prepare('SELECT * FROM assets ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as AssetRow[];
  }

  // ---------- customer sessions ----------
  insertSession(s: { token_sha256: string; account_id: string; source: string; created_at: number; expires_at: number }): void {
    this.db.prepare('INSERT INTO sessions (token_sha256, account_id, source, created_at, expires_at) VALUES (?,?,?,?,?)').run(s.token_sha256, s.account_id, s.source, s.created_at, s.expires_at);
  }
  sessionAccount(tokenSha256: string, now: number): string | undefined {
    const r = this.db.prepare('SELECT account_id FROM sessions WHERE token_sha256 = ? AND revoked_at IS NULL AND expires_at > ?').get(tokenSha256, now) as { account_id: string } | undefined;
    return r?.account_id;
  }
  revokeSession(tokenSha256: string): void {
    this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_sha256 = ? AND revoked_at IS NULL').run(Date.now(), tokenSha256);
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

  // ---------- gift grants ----------
  getGiftGrant(accountId: string): GiftGrantRow | undefined {
    return this.db.prepare('SELECT * FROM gift_grants WHERE account_id = ?').get(accountId) as unknown as GiftGrantRow | undefined;
  }
  /** Insert the grant only if absent; returns the row (existing or new). Idempotent. */
  ensureGiftGrant(accountId: string, amountQuota: number, note?: string): GiftGrantRow {
    this.db.prepare('INSERT OR IGNORE INTO gift_grants (account_id, amount_quota, remaining_quota, granted_at, note) VALUES (?,?,?,?,?)')
      .run(accountId, amountQuota, amountQuota, Date.now(), note ?? null);
    return this.getGiftGrant(accountId)!;
  }
  /** Atomically take up to `quota` from the remaining gift; returns the amount actually taken (0 if none left). */
  takeGift(accountId: string, quota: number): number {
    const take = Math.max(0, Math.floor(quota));
    if (take === 0) return 0;
    // Partial take: deduct MIN(take, remaining_quota) atomically (single-threaded sqlite).
    const before = this.db.prepare('SELECT remaining_quota FROM gift_grants WHERE account_id = ?').get(accountId) as { remaining_quota: number } | undefined;
    if (!before || before.remaining_quota <= 0) return 0;
    const want = Math.min(take, before.remaining_quota);
    const r = this.db.prepare('UPDATE gift_grants SET remaining_quota = remaining_quota - ? WHERE account_id = ? AND remaining_quota >= ?')
      .run(want, accountId, want);
    return Number(r.changes) === 1 ? want : 0;
  }
  /** Give back gift quota that was reserved at hold time but not consumed. */
  returnGift(accountId: string, quota: number): void {
    const q = Math.max(0, Math.floor(quota));
    if (q === 0) return;
    this.db.prepare('UPDATE gift_grants SET remaining_quota = remaining_quota + ? WHERE account_id = ?').run(q, accountId);
  }
  addGift(accountId: string, quota: number): void {
    this.db.prepare('INSERT INTO gift_grants (account_id, amount_quota, remaining_quota, granted_at, note) VALUES (?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET remaining_quota = remaining_quota + excluded.remaining_quota, amount_quota = amount_quota + excluded.amount_quota')
      .run(accountId, quota, quota, Date.now(), 'admin top-up');
  }

  // ---------- text requests ----------
  insertTextRequest(r: TextRequestRow): void {
    this.db.prepare(`INSERT INTO text_requests (id, account_id, client_request_id, request_hash, tier, upstream_model, request_json, status, hold_quota, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.account_id, r.client_request_id, r.request_hash, r.tier, r.upstream_model, r.request_json, r.status, r.hold_quota, r.created_at);
  }
  getTextRequest(id: string): TextRequestRow | undefined {
    return this.db.prepare('SELECT * FROM text_requests WHERE id = ?').get(id) as unknown as TextRequestRow | undefined;
  }
  findTextByClientRequest(accountId: string, clientRequestId: string): TextRequestRow | undefined {
    return this.db.prepare('SELECT * FROM text_requests WHERE account_id = ? AND client_request_id = ?').get(accountId, clientRequestId) as unknown as TextRequestRow | undefined;
  }
  updateTextRequest(id: string, patch: Partial<TextRequestRow>): void {
    const keys = Object.keys(patch).filter((k) => k !== 'id');
    if (!keys.length) return;
    this.db.prepare(`UPDATE text_requests SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => (patch as Record<string, unknown>)[k] as never), id);
  }
  listTextRequests(accountId: string, limit = 50): TextRequestRow[] {
    return this.db.prepare('SELECT * FROM text_requests WHERE account_id = ? ORDER BY created_at DESC LIMIT ?').all(accountId, limit) as unknown as TextRequestRow[];
  }

  addTextLedger(r: Omit<TextLedgerRow, 'id' | 'created_at'>): number {
    const res = this.db.prepare('INSERT INTO text_ledger (request_id, account_id, type, amount_quota, cost_usd_micros, wallet_status, note, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(r.request_id, r.account_id, r.type, r.amount_quota, r.cost_usd_micros, r.wallet_status, r.note, Date.now());
    return Number(res.lastInsertRowid);
  }
  textLedgerFor(requestId: string): TextLedgerRow[] {
    return this.db.prepare('SELECT * FROM text_ledger WHERE request_id = ? ORDER BY id').all(requestId) as unknown as TextLedgerRow[];
  }
  setTextLedgerWallet(id: number, status: WalletStatus, error?: string | null): void {
    this.db.prepare('UPDATE text_ledger SET wallet_status = ?, note = COALESCE(?, note) WHERE id = ?').run(status, error ?? null, id);
  }
  getTextLedger(id: number): TextLedgerRow | undefined {
    return this.db.prepare('SELECT * FROM text_ledger WHERE id = ?').get(id) as unknown as TextLedgerRow | undefined;
  }
  /** Release ledger rows still pending for a text request. */
  pendingTextReleases(requestId: string): TextLedgerRow[] {
    return this.db.prepare(`SELECT * FROM text_ledger WHERE request_id = ? AND type = 'release' AND wallet_status IN ('pending','failed') ORDER BY id`).all(requestId) as unknown as TextLedgerRow[];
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
