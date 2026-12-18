// Where relayed reference files (素材中转) are kept, and how the supplier gets a link.
//
// Two interchangeable back ends; the generation code only sees BlobStore:
//   - local: files on this machine, served by our relay listener (src/assets.ts) behind a
//     configurable public base URL (reverse proxy / tunnel). Used in phase 0.
//   - s3:    any S3-compatible object storage (Cloudflare R2, Aliyun OSS, Tencent COS,
//     AWS S3). Upload with a signed PUT, hand the supplier a presigned GET URL
//     (AWS Signature V4, query-string form), delete with a signed DELETE. For launch.
// Switching is configuration only (RTV_ASSET_STORE=s3 + RTV_S3_*), no code change.
import { createHash, createHmac } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface BlobStore {
  readonly kind: 'local' | 's3';
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Link the supplier can fetch without logging in, valid for ttlMs. */
  signedGetUrl(key: string, ttlMs: number): { url: string; expiresAt: number };
}

// ---------- local disk (served by the relay listener) ----------
export class LocalBlobStore implements BlobStore {
  readonly kind = 'local';
  readonly dir: string;
  /** Set once the relay listener knows its public base URL. */
  private signer: ((key: string, ttlMs: number) => { url: string; expiresAt: number }) | undefined;

  constructor(dir: string) { this.dir = dir; }

  pathOf(key: string): string {
    if (!/^[\w.-]+$/.test(key)) throw new Error(`bad key ${key}`);
    return join(this.dir, key);
  }
  async put(key: string, body: Buffer): Promise<void> { await writeFile(this.pathOf(key), body, { mode: 0o600 }); }
  async delete(key: string): Promise<void> { await rm(this.pathOf(key), { force: true }); }
  setSigner(fn: (key: string, ttlMs: number) => { url: string; expiresAt: number }): void { this.signer = fn; }
  signedGetUrl(key: string, ttlMs: number): { url: string; expiresAt: number } {
    if (!this.signer) throw new Error('relay not started');
    return this.signer(key, ttlMs);
  }
}

// ---------- S3-compatible object storage ----------
export interface S3Config {
  /** e.g. https://<account>.r2.cloudflarestorage.com, https://oss-cn-hangzhou.aliyuncs.com, https://cos.ap-shanghai.myqcloud.com */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** true: https://endpoint/bucket/key (R2, MinIO). false: https://bucket.endpoint/key (OSS, COS, AWS). */
  pathStyle: boolean;
  /** Optional prefix inside the bucket, e.g. "relay/". */
  prefix?: string;
}

const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (p: string): string => p.split('/').map(enc).join('/');
const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest();
const hex = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** AWS Signature Version 4 for one S3 request. Exported for the published-test-vector check. */
export function sigV4(o: {
  method: string; host: string; path: string; query: Record<string, string>; headers: Record<string, string>;
  payloadHash: string; region: string; accessKeyId: string; secretAccessKey: string; now: Date; presignExpiresSec?: number;
}): { query: Record<string, string>; authorization?: string; signature: string } {
  const amzDate = o.now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const headers: Record<string, string> = { ...o.headers, host: o.host };
  if (o.presignExpiresSec === undefined) headers['x-amz-date'] = amzDate;
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const signedHeaders = names.join(';');
  const query: Record<string, string> = { ...o.query };
  if (o.presignExpiresSec !== undefined) {
    Object.assign(query, {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${o.accessKeyId}/${scope}`,
      'X-Amz-Date': amzDate, 'X-Amz-Expires': String(o.presignExpiresSec), 'X-Amz-SignedHeaders': signedHeaders,
    });
  }
  const canonicalQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&');
  const canonical = [o.method, o.path, canonicalQuery, names.map((n) => `${n}:${lower[n]}\n`).join(''), signedHeaders, o.payloadHash].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${o.secretAccessKey}`, day);
  const signature = hmac(hmac(hmac(hmac(kDate, o.region), 's3'), 'aws4_request'), toSign).toString('hex');
  if (o.presignExpiresSec !== undefined) return { query: { ...query, 'X-Amz-Signature': signature }, signature };
  return { query, signature, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

export class S3BlobStore implements BlobStore {
  readonly kind = 's3';
  private readonly c: S3Config;
  private readonly host: string;
  private readonly origin: string;
  constructor(c: S3Config) {
    this.c = c;
    const u = new URL(c.endpoint);
    if (u.protocol !== 'https:') throw new Error('S3 endpoint must be https');
    this.host = c.pathStyle ? u.host : `${c.bucket}.${u.host}`;
    this.origin = `https://${this.host}`;
  }
  private path(key: string): string {
    const k = `${this.c.prefix ?? ''}${key}`;
    return this.c.pathStyle ? `/${encPath(this.c.bucket)}/${encPath(k)}` : `/${encPath(k)}`;
  }
  private async send(method: 'PUT' | 'DELETE', key: string, body?: Buffer, contentType?: string): Promise<void> {
    const payloadHash = hex(body ?? '');
    const headers: Record<string, string> = { 'x-amz-content-sha256': payloadHash };
    if (contentType) headers['content-type'] = contentType;
    const now = new Date();
    const s = sigV4({ method, host: this.host, path: this.path(key), query: {}, headers, payloadHash, region: this.c.region, accessKeyId: this.c.accessKeyId, secretAccessKey: this.c.secretAccessKey, now });
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const res = await fetch(`${this.origin}${this.path(key)}`, {
      method, headers: { ...headers, 'x-amz-date': amzDate, authorization: s.authorization! },
      body: body ? new Uint8Array(body) : undefined, signal: AbortSignal.timeout(60_000),
    });
    await res.body?.cancel();
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`object storage ${method}: HTTP ${res.status}`);
  }
  put(key: string, body: Buffer, contentType: string): Promise<void> { return this.send('PUT', key, body, contentType); }
  delete(key: string): Promise<void> { return this.send('DELETE', key); }
  signedGetUrl(key: string, ttlMs: number): { url: string; expiresAt: number } {
    const now = new Date();
    const expires = Math.max(1, Math.min(7 * 24 * 3600, Math.round(ttlMs / 1000)));
    const s = sigV4({ method: 'GET', host: this.host, path: this.path(key), query: {}, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD', region: this.c.region, accessKeyId: this.c.accessKeyId, secretAccessKey: this.c.secretAccessKey, now, presignExpiresSec: expires });
    const qs = Object.keys(s.query).sort().map((k) => `${enc(k)}=${enc(s.query[k])}`).join('&');
    return { url: `${this.origin}${this.path(key)}?${qs}`, expiresAt: now.getTime() + expires * 1000 };
  }
}
