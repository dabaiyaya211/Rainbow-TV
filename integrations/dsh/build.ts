import { existsSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

export interface BuildPluginOptions {
  root?: string;
  outDir?: string;
}

export interface BuildPluginResult {
  outDir: string;
  serverEntry: string;
  clientEntry: string;
  copiedFiles: string[];
}

export async function buildPlugin(options: BuildPluginOptions = {}): Promise<BuildPluginResult> {
  const repoRoot = path.resolve(options.root ?? REPO_ROOT);
  const dshDir = path.join(repoRoot, 'integrations', 'dsh');
  const pluginSrcDir = path.join(dshDir, 'plugin', 'src');
  const outDir = path.resolve(options.outDir ?? path.join(dshDir, 'dist', 'plugin'));
  const libDir = path.join(outDir, 'lib');

  await rm(outDir, { recursive: true, force: true });
  await mkdir(libDir, { recursive: true });

  const serverOut = path.join(libDir, 'index.js');
  const clientOut = path.join(libDir, 'client.js');

  await esbuild.build({
    entryPoints: [path.join(pluginSrcDir, 'index.ts')],
    outfile: serverOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    sourcemap: false,
    external: ['@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools'],
  });

  await esbuild.build({
    entryPoints: [path.join(pluginSrcDir, 'client.tsx')],
    outfile: clientOut,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    charset: 'utf8',
    sourcemap: false,
    loader: {
      '.css': 'text',
      '.jpg': 'dataurl',
      '.webp': 'dataurl',
      '.png': 'dataurl',
    },
    external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-sidebar-right'],
    banner: {
      js: 'window.__ModuleLoader__.load({id:"opentv-dsh",factory:(require)=>{var module={exports:{}};var exports=module.exports;',
    },
    footer: {
      js: '\nreturn module.exports;}});',
    },
  });

  const copies: Array<[string, string]> = [
    [path.join(dshDir, 'plugin', 'package.json'), path.join(outDir, 'package.json')],
    [path.join(pluginSrcDir, 'style.css'), path.join(outDir, 'style.css')],
    [path.join(dshDir, 'README.md'), path.join(outDir, 'README.md')],
    [path.join(repoRoot, 'LICENSE'), path.join(outDir, 'LICENSE')],
  ];

  const copiedFiles: string[] = [];
  for (const [src, dest] of copies) {
    if (existsSync(src)) {
      await copyFile(src, dest);
      copiedFiles.push(dest);
    }
  }

  return {
    outDir,
    serverEntry: serverOut,
    clientEntry: clientOut,
    copiedFiles,
  };
}

const invokedPath = process.argv[1];
if (invokedPath && path.resolve(invokedPath) === path.resolve(__filename)) {
  buildPlugin()
    .then((result) => {
      console.log(`[opentv-dsh] Built plugin to ${result.outDir}`);
      console.log(`  server: ${result.serverEntry}`);
      console.log(`  client: ${result.clientEntry}`);
    })
    .catch((err) => {
      console.error('[opentv-dsh] Build failed:', err);
      process.exit(1);
    });
}
