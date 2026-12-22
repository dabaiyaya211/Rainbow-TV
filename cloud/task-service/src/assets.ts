// Asset relay (素材中转).
//
//   client ──POST /api/assets──► our disk (temporary)
//   task submit ──► signed, expiring HTTPS link ──► supplier fetches it
//   task finished ──► file deleted        (never-used uploads: deleted after unusedTtlMs)
//
// The supplier needs a public HTTPS link it can fetch without logging in. Where
// the file lives is a BlobStore (src/storage.ts):
//   - local (phase 0): our disk, served by a SEPARATE small listener (relay) that
//     only knows GET/HEAD /r/<asset>/<expiry>/<signature>.<ext>. That listener is
//     the only thing that ever has to be reachable from the internet (reverse
//     proxy or tunnel to its port). The generation API, admin API and New API stay private.
//   - s3 (launch): S3-compatible object storage with presigned links; no relay listener.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename } from 'node:path';
import type { RelayConfig } from './config.ts';
import type { AssetRow, Store } from './db.ts';
import { type BlobStore, LocalBlobStore } from './storage.ts';

/** Storage key of an asset (older rows stored a full path). */
const keyOf = (a: AssetRow): string => basename(a.path);

export const ASSET_ID_RE = /^asset_[a-f0-9]{32}$/;

const IMAGE_TYPES: Record<string, { ext: string; sniff: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', sniff: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', sniff: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: 'webp', sniff: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
};

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Extra fields for the error body (for example retry_after_ms). */
  extra: Record<string, unknown> = {};
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
  withExtra(extra: Record<string, unknown>): this { this.extra = extra; return this; }
}

export class AssetService {
  private readonly store: Store;
  private readonly cfg: RelayConfig;
  /** Base URL handed to the supplier (public URL, or the relay listener itself). */
  baseUrl = '';
  private relay?: Server;
  readonly blob: BlobStore;
  /** Recent relay requests (also printed to the service log): who fetched what, with which result. */
  readonly relayLog: string[] = [];

  constructor(store: Store, cfg: RelayConfig, blob?: BlobStore) {
    this.store = store;
    this.cfg = cfg;
    this.blob = blob ?? new LocalBlobStore(store.assetDir);
  }

  get maxBytes(): number { return this.cfg.maxAssetBytes; }

  /** Store an upload. The body must really be a PNG / JPEG / WebP image (checked by its first bytes, not by its name). */
  async upload(accountId: string, body: Buffer, contentType: string | undefined, filename: string | undefined): Promise<AssetRow> {
    const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
    const spec = IMAGE_TYPES[type];
    if (!spec) throw new HttpError(415, 'unsupported_media_type', 'Upload a PNG, JPEG or WebP image (Content-Type image/png, image/jpeg or image/webp)');
    if (body.length === 0) throw new HttpError(400, 'invalid_request', 'empty upload');
    if (!spec.sniff(body)) throw new HttpError(415, 'unsupported_media_type', `the file is not a valid ${type} image`);
    const id = `asset_${randomUUID().replace(/-/g, '')}`;
    const path = `${id}.${spec.ext}`;
    await this.blob.put(path, body, type);
    const now = Date.now();
    const row = {
      id, account_id: accountId, kind: 'image', content_type: type, bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'), path,
      filename: filename ? filename.slice(0, 200) : null, created_at: now, expires_at: now + this.cfg.unusedTtlMs,
    };
    this.store.insertAsset(row);
    return this.store.getAsset(id)!;
  }

  /** An asset this account may use in a new generation. */
  usable(accountId: string, id: string): AssetRow | undefined {
    const a = this.store.getAsset(id);
    if (!a || a.account_id !== accountId || a.deleted_at) return undefined;
    return a;
  }

  private sign(id: string, exp: number): string {
    return createHmac('sha256', this.cfg.secret).update(`${id}.${exp}`).digest('base64url').slice(0, 43);
  }

  /** Signed link the supplier can fetch until it expires. */
  signedUrl(a: AssetRow, ttlMs = this.cfg.urlTtlMs): { url: string; expiresAt: number } {
    return this.blob.signedGetUrl(keyOf(a), ttlMs);
  }

  private relayUrl(key: string, ttlMs: number): { url: string; expiresAt: number } {
    const id = key.split('.')[0];
    const ext = key.split('.')[1] ?? 'bin';
    const exp = Math.floor((Date.now() + ttlMs) / 1000);
    return { url: `${this.baseUrl}/r/${id}/${exp}/${this.sign(id, exp)}.${ext}`, expiresAt: exp * 1000 };
  }

  async delete(a: AssetRow, reason: string): Promise<void> {
    await this.blob.delete(keyOf(a));
    this.store.updateAsset(a.id, { deleted_at: Date.now(), delete_reason: reason });
  }

  /** Delete what is no longer needed. Called from the worker tick. */
  async sweep(): Promise<number> {
    const due = this.store.assetsToDelete(Date.now());
    for (const a of due) await this.delete(a, a.first_used_at ? 'generation finished' : 'never used, expired');
    return due.length;
  }

  view(a: AssetRow): Record<string, unknown> {
    return {
      id: a.id, object: 'asset', kind: a.kind, content_type: a.content_type, bytes: a.bytes, sha256: a.sha256, filename: a.filename,
      created_at: a.created_at, expires_at: a.first_used_at ? null : a.expires_at, used: a.first_used_at !== null,
      deleted: a.deleted_at !== null, deleted_at: a.deleted_at,
    };
  }

  // ---------- relay listener ----------
  private noteRelay(req: IncomingMessage, status: number, assetId: string | null, why: string): void {
    // Never log the signature or the full link. cf-connecting-ip is set by a Cloudflare tunnel.
    const ip = String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? '-');
    const line = `${new Date().toISOString()} ${req.method} ${status} ${assetId ?? '-'} ${why} ip=${ip} ua=${JSON.stringify(String(req.headers['user-agent'] ?? '').slice(0, 80))}`;
    this.relayLog.push(line);
    if (this.relayLog.length > 500) this.relayLog.shift();
    console.log(`[relay] ${line}`);
  }

  /**
   * Bad or expired signature -> 403, anything unknown or already deleted -> 404.
   * Plain status text only: no directory listing, no error details.
   */
  private handleRelay(req: IncomingMessage, res: import('node:http').ServerResponse): void {
    const deny = (status: number, id: string | null, why: string): void => {
      this.noteRelay(req, status, id, why);
      res.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(status === 403 ? 'Forbidden' : status === 405 ? 'Method Not Allowed' : 'Not Found');
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405, null, 'method');
    const m = /^\/r\/(asset_[a-f0-9]{32})\/(\d{9,12})\/([A-Za-z0-9_-]{43})\.[a-z]{2,5}$/.exec((req.url ?? '').split('?')[0]);
    if (!m) return deny(404, null, 'no such link');
    const [, id, expStr, sig] = m;
    const exp = Number(expStr);
    const want = Buffer.from(this.sign(id, exp));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return deny(403, id, 'bad signature');
    if (exp * 1000 < Date.now()) return deny(403, id, 'expired');
    const a = this.store.getAsset(id);
    if (!a || a.deleted_at) return deny(404, id, 'deleted');
    this.store.noteAssetFetch(id);
    this.noteRelay(req, 200, id, `served ${a.bytes} bytes`);
    res.writeHead(200, {
      'content-type': a.content_type, 'content-length': String(a.bytes), 'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream((this.blob as LocalBlobStore).pathOf(keyOf(a))).on('error', () => res.destroy()).pipe(res);
  }

  /** Local store only: start the relay listener and sign links against the public base URL. */
  async startRelay(): Promise<void> {
    if (!(this.blob instanceof LocalBlobStore)) return;
    this.blob.setSigner((key, ttl) => this.relayUrl(key, ttl));
    if (this.cfg.port < 0) { this.baseUrl = (this.cfg.publicUrl ?? '').replace(/\/+$/, ''); return; }
    this.relay = createServer((req, res) => this.handleRelay(req, res));
    await new Promise<void>((resolve) => this.relay!.listen(this.cfg.port, this.cfg.host, resolve));
    const addr = this.relay.address() as AddressInfo;
    this.baseUrl = (this.cfg.publicUrl ?? `http://${addr.address}:${addr.port}`).replace(/\/+$/, '');
  }

  get relayListenUrl(): string | null {
    const addr = this.relay?.address() as AddressInfo | null | undefined;
    return addr ? `http://${addr.address}:${addr.port}` : null;
  }

  /** Links can be handed to the supplier: public HTTPS, or plain http explicitly allowed (mock only). */
  get linksUsable(): boolean { return this.blob.kind === 's3' || this.baseUrl.startsWith('https://') || (this.cfg.allowHttp && this.baseUrl.startsWith('http://')); }

  async stop(): Promise<void> {
    if (!this.relay) return;
    this.relay.closeAllConnections();
    await new Promise<void>((resolve) => this.relay!.close(() => resolve()));
  }
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, 'payload_too_large', `file larger than ${limit} bytes`);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'payload_too_large', `file larger than ${limit} bytes`);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
