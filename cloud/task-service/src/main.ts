// Entry point. All settings (and secrets) come from the environment; see docs/cloud/M0-B-test-backend.md.
import { loadConfig } from './config.ts';
import { startApp } from './server.ts';

const cfg = loadConfig(process.env);
const app = await startApp(cfg);
console.log(`[task-service] listening on ${app.url} wallet=${app.wallet.kind} suppliers=${cfg.suppliers.map((s) => `${s.id}@${new URL(s.baseUrl).host}${s.apiKey ? '' : '(no key)'}`).join(',')}`);

const shutdown = (): void => { void app.stop().then(() => process.exit(0)); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
