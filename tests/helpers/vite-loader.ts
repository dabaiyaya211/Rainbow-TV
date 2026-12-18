import type { TestContext } from 'node:test';
import type { InlineConfig } from 'vite';

async function createTestViteServer(
  mode: 'modules' | 'proxy',
  t: TestContext,
  options: Pick<InlineConfig, 'configFile' | 'define'> = {},
) {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: 'web/vite.config.ts',
    ...options,
    // Vite 6 starts a standalone socket in middleware mode even with HMR off.
    server: { middlewareMode: mode === 'modules', port: 0, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  return vite;
}

export function createTestViteModuleLoader(t: TestContext, options?: Pick<InlineConfig, 'configFile' | 'define'>) {
  return createTestViteServer('modules', t, options);
}

export async function startTestViteProxy(t: TestContext) {
  const vite = await createTestViteServer('proxy', t);
  await vite.listen();
  return vite;
}
