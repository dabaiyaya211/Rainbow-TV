import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { loadLocalEnvOnce, ProviderService } from '../server/providers/store.ts';

test('CLI history stays off process arguments in the actual Antigravity and generic adapters',
  { skip: process.platform === 'win32' }, async t => {
    const home = await mkdtemp(path.join(tmpdir(), 'opentv-argv-'));
    const original = process.env;
    loadLocalEnvOnce(home);
    process.env = { HOME: home, PATH: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' };
    t.after(async () => {
      process.env = original;
      await rm(home, { recursive: true, force: true });
    });
    const bin = path.join(home, 'fixture');
    await writeFile(bin, `#!${process.execPath}
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args[0] === 'acp') {
        // Fail during initialization, so the runtime has to take its real stream-json fallback.
        process.stdin.once('data', () => process.exit(1));
      } else {
        const stdin = fs.readFileSync(0, 'utf8');
        fs.writeFileSync('capture.json', JSON.stringify({ args, stdin }));
        if (args.includes('--output-format')) {
          const result = args.includes('--resume')
            ? { status: 'ERROR', response: '', error: 'private diagnostic' }
            : { status: 'SUCCESS', response: 'ok', conversation_id: 'thread-fixture', usage: { total_tokens: 9 } };
          console.log(JSON.stringify({ event: 'result', result }));
        } else {
          console.log('ok');
        }
      }
    `, { mode: 0o700 });
    // Replace discovery only. The runtime and adapters still spawn a fresh local process.
    const hook = registerHooks({
      resolve(specifier, context, next) {
        if (specifier !== './discovery.ts' || !context.parentURL?.endsWith('/server/agents/runtime.ts')) {
          return next(specifier, context);
        }
        const stub = `
          export * from ${JSON.stringify(new URL(specifier, context.parentURL).href)};
          export const discoverLocalAgents = async () => [{ id: 'custom', argsTemplate: ['--prompt={prompt}'] }];
          export const resolveDiscoveredAgentBinary = async () => ${JSON.stringify(bin)};
        `;
        return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
      },
    });
    const { AgentRuntime } = await import('../server/agents/runtime.ts').finally(() => hook.deregister());
    const projectStore = new ProjectStore(home);
    const { project, canvas } = await projectStore.createProject({ name: 'CLI isolation' });
    const runtime = new AgentRuntime({ projectStore, providers: new ProviderService(path.join(home, 'config.json')) });
    for (const agentId of ['agy', 'custom', 'aider']) {
      await t.test(agentId, async () => {
        const session = await runtime.createSession(project.id, { agentId, canvasId: canvas.id, mode: 'plan' });
        session.messages.push({
          id: 'earlier', role: 'user', canvasId: canvas.id, agentId, createdAt: session.createdAt,
          content: 'private-earlier-request', status: 'completed',
        });
        session.compactedSummary = 'private-summary';
        session.compactedAgentId = agentId;
        session.compactedCanvasId = canvas.id;
        await runtime.saveSession(session);
        const content = 'Current request\nwith "quotes"';
        const result = await runtime.sendMessage(project.id, session.id, { content });
        const { args, stdin } = JSON.parse(await readFile(path.join(project.rootDir, 'capture.json'), 'utf8')) as {
          args: string[]; stdin: string;
        };
        assert.doesNotMatch(args.join(' '), /private-earlier-request|private-summary/);
        if (agentId === 'agy') {
          assert.equal(result.messages.at(-1)?.content, 'ok');
          assert.equal(result.threadId, 'thread-fixture');
          assert.equal(result.lastTurnUsage?.totalTokens, 9);
          assert.ok(!args.includes('-p') && !args.includes('--yolo') && !args.includes('--dangerously-skip-permissions'));
          assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
          assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
          assert.equal(args[args.indexOf('--mode') + 1], 'plan');
          assert.doesNotMatch(args.join(' '), /Current request/);
          assert.equal(stdin.split('\n').length, 2);
          const payload = JSON.parse(stdin);
          assert.equal(payload.event, 'user');
          assert.ok(payload.message.content.includes(content));
          assert.match(payload.message.content, /private-earlier-request/);
          assert.match(payload.message.content, /private-summary/);
          await assert.rejects(runtime.sendMessage(project.id, session.id, { content: 'Continue' }), /Antigravity/);
          const resumed = JSON.parse(await readFile(path.join(project.rootDir, 'capture.json'), 'utf8'));
          assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], 'thread-fixture');
          assert.doesNotMatch(resumed.args.join(' '), /Continue|private-summary/);
          assert.doesNotMatch(resumed.stdin, /private-earlier-request/);
        } else {
          assert.ok(args.some(arg => arg.includes(content)));
          assert.equal(stdin, '');
        }
      });
    }
  });
