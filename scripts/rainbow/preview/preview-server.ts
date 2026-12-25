// Rainbow-TV local web preview launcher (RAI-48).
// Serves the built web UI plus the local API on 127.0.0.1 only. It does not write the runtime
// state file and does not touch installed MCP hosts, so it never interferes with a desktop install.
// Always started through run-server.sh, which isolates HOME / data directories and unsets proxies.
// It is installed next to the checkout (not inside it) so the preview can start from any main commit.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appDir = process.env.RAINBOW_PREVIEW_APP;
if (!appDir) throw new Error('RAINBOW_PREVIEW_APP (the checkout directory) is required');
const { startServer } = await import(pathToFileURL(path.join(appDir, 'server', 'index.ts')).href);

const port = Number(process.env.RAINBOW_PREVIEW_PORT || 41780);
const handle = await startServer({ host: '127.0.0.1', port, writeRuntimeState: false });
console.log(`Rainbow-TV preview listening on ${handle.url}`);
const stop = async () => { await handle.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
