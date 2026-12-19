// Free connectivity check for 造片工厂: ONLY calls GET /v1/models.
// It never submits a generation, so it cannot cost money.
//
//   node scripts/check-upstream-models.ts [--raw]
//
// The key is read from TOKENFREE_API_KEY, or VIDEO_KEY (the name of the
// Paperclip secret, 2026-12-18). It is
// never printed. --raw also prints the first model object as returned, so we
// can confirm which fields (duration limits, resolutions, price) exist.
import { TokenFreeAdapter } from '../src/suppliers/tokenfree.ts';

const env = process.env;
const baseUrl = env.TOKENFREE_BASE_URL ?? 'https://creative.tokenfree.dev';
const apiKey = env.TOKENFREE_API_KEY || env.VIDEO_KEY;
if (!apiKey) {
  console.error('Neither TOKENFREE_API_KEY nor VIDEO_KEY is set (expected from the secret store). Nothing was called.');
  process.exit(2);
}

const started = Date.now();
const res = await fetch(`${baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/models`, {
  headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(30_000),
});
const ms = Date.now() - started;
console.log(`GET ${new URL(baseUrl).host}/v1/models -> HTTP ${res.status} in ${ms} ms`);
if (!res.ok) {
  const text = (await res.text()).slice(0, 300).replaceAll(apiKey, '***');
  console.log(`body: ${text}`);
  process.exit(1);
}
const body = await res.json() as { data?: Record<string, unknown>[] } | Record<string, unknown>[];
const list = Array.isArray(body) ? body : body.data ?? [];
if (process.argv.includes('--raw') && list[0]) console.log('first model object:', JSON.stringify(list[0], null, 2));

// Parse exactly as the service does.
const adapter = new TokenFreeAdapter({ baseUrl, apiKey, submitTimeoutMs: 30_000, requestTimeoutMs: 30_000, downloadTimeoutMs: 30_000, maxVideoBytes: 1 });
const models = await adapter.listModels();
console.log(`${models.length} models:`);
for (const m of models) {
  const parts = [
    m.minSeconds !== undefined || m.maxSeconds !== undefined ? `${m.minSeconds ?? '?'}-${m.maxSeconds ?? '?'}s` : 'duration limits: not reported',
    m.resolutions ? m.resolutions.join('/') : 'resolutions: not reported',
    m.costUsdPerSecond !== undefined ? `$${m.costUsdPerSecond}/s` : 'price: not reported',
  ];
  console.log(`  - ${m.id}  (${parts.join(', ')})`);
}
console.log('No generation was submitted.');
