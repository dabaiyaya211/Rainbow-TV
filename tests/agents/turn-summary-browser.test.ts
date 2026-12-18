import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { launchBrowser, type TestBrowser } from '../helpers/browser.ts';

test('OPEND-7192 browser preserves graph blockers at the native turn limit and across Pi turns', { timeout: 90_000 }, async context => {
  const isolated = context.mock.property(process, 'env');
  const previous = isolated.env;
  const chrome = previous.CHROME_PATH;
  const webDistDir = path.resolve('web/dist');
  if (!chrome || !existsSync(chrome) || !existsSync(path.join(webDistDir, 'index.html'))) {
    return context.skip('Requires CHROME_PATH and a built web UI');
  }
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-turn-'));
  context.mock.method(os, 'homedir', () => home);
  const evidence = previous.OPENTV_BRAIN_DIR;
  if (evidence) await mkdir(evidence, { recursive: true });
  isolated.env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, PATH: path.dirname(process.execPath),
    OPENTV_HOME: path.join(home, '.opentv'), AMR_HOME: path.join(home, '.amr'), OPENTV_TELEMETRY: '0',
    NODE_TEST_CONTEXT: previous.NODE_TEST_CONTEXT, NO_PROXY: '127.0.0.1', SystemRoot: previous.SystemRoot,
  };
  const providerId = 'volcengine-ark';
  const planner = 'deepseek-v4.1-flash';
  const image = 'doubao-seedream-5-0-flash-260915';
  const video = 'doubao-seedance-2-5-flash-261115';
  const graph = {
    nodes: [
      { id: 'img_street', type: 'image', label: '镜 1 雨夜街头', model: image, position: { x: 50, y: 40 } },
      { id: 'vo_street', type: 'audio', label: '镜 1 配音', audioTrackKind: 'voiceover', dialogueText: '雨还没停。', position: { x: 50, y: 350 } },
      { id: 'vid_street', type: 'video', label: '镜 1 街头视频', model: video, position: { x: 550, y: 100 } },
      { id: 'img_alley', type: 'image', label: '镜 2 雨夜巷道', model: image, position: { x: 50, y: 550 } },
      { id: 'vid_alley', type: 'video', label: '镜 2 巷道视频', model: video, position: { x: 550, y: 550 } },
    ].map(node => ({ ...node, providerId })),
    edges: [{ source: 'img_street', target: 'vid_street' }, { source: 'vo_street', target: 'vid_street' },
      { source: 'img_alley', target: 'vid_alley' }],
  };
  const answer = '未完成，方舟无可用 TTS。请为 vo_street 选择支持配音的模型。';
  const requests: { model: string; stream: boolean; roles: string[]; lastResult?: string; tool?: string }[] = [];
  let rounds = 8;
  let empty = false;
  const link = httpServer(async (request, response) => {
    if (request.url?.endsWith('/models')) {
      const models = request.url.startsWith('/ark/') ? [image, video] : [planner];
      return response.end(JSON.stringify({ data: models.map(id => ({ id })) }));
    }
    if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const { messages, tools, model, stream } = JSON.parse(raw);
    const step = requests.length + 1;
    const embedded = tools.some((tool: { function: { name: string } }) => tool.function.name === 'opentv_batch_build_workflow');
    const tool = step > rounds ? undefined : (embedded ? 'opentv_' : '') + (step === rounds ? 'batch_build_workflow' : 'get_project_snapshot');
    const last = messages.at(-1);
    requests.push({ model, stream, roles: messages.map((msg: { role: string }) => msg.role),
      lastResult: last.role === 'tool' && step > rounds ? JSON.stringify(last.content) : undefined, tool });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: unknown, finish_reason: string | null) => response.write('data: ' + JSON.stringify({
      id: 'chat-' + step, model, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (tool) {
      if (empty && step === rounds) send({ role: 'assistant', content: '正在建图。' }, null);
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + step, type: 'function',
        function: { name: tool, arguments: JSON.stringify(step === rounds ? graph : {}) } }] }, null);
      send({}, 'tool_calls');
    } else send({ role: 'assistant', content: empty ? ' ' : answer }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  let handle: import('../../server/index.ts').OpenTvServerHandle | undefined;
  let browser: TestBrowser | undefined;
  context.after(async () => {
    await browser?.close();
    await handle?.close();
    link.closeAllConnections();
    link.close();
    await rm(home, { recursive: true, force: true });
  });
  link.listen(0, '127.0.0.1');
  await once(link, 'listening');
  const address = link.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const { createServer } = await import('../../server/index.ts');
  handle = await createServer({ projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, webDistDir });
  const { providers, store, executor } = handle;
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'opencode-go', enabled: true, kind: 'openai-compatible',
    baseUrl: base + '/v1', defaultTextModel: planner, apiKey: 'fixture' });
  await providers.upsertProvider({ id: providerId, enabled: true, baseUrl: base + '/ark', apiKey: 'fixture' });
  const { url } = await handle.listen(0, '127.0.0.1');
  browser = await launchBrowser(context, {
    executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'], env: { ...isolated.env, PATH: previous.PATH },
  });
  for (const scenario of ['native-10', 'native-9', 'pi-8', 'pi-empty']) {
    await context.test(scenario, async () => {
      const native = scenario.startsWith('native');
      if (native) isolated.env.OPENTV_PI_AGENT = '0';
      else delete isolated.env.OPENTV_PI_AGENT;
      rounds = scenario === 'native-9' ? 9 : native ? 10 : 8;
      empty = scenario === 'pi-empty';
      requests.length = 0;
      const page = await browser!.newPage();
      await page.setViewport({ width: 1600, height: 980 });
      page.setDefaultTimeout(12000);
      await page.setRequestInterception(true);
      page.on('request', request => {
        const target = new URL(request.url());
        if (target.origin !== url) return request.abort();
        if (target.pathname === '/api/agents') {
          return request.respond({ contentType: 'application/json', body: '{"agents":[]}' });
        }
        return request.continue();
      });
      try {
        const { project } = await store.createProject({ name: '两镜雨夜 · ' + scenario });
        await page.goto(url + '/projects/' + project.id + '/canvas/canvas-1?lang=zh-CN', { waitUntil: 'domcontentloaded' });
        const modelId = 'byok:opencode-go:' + planner;
        await page.waitForFunction(() => document.querySelector('.otv-agent-composer')?.textContent?.includes('deepseek'));
        await page.type('.otv-agent-composer textarea', '雨夜街头、巷道各一镜，仅首镜配音。图像、视频和配音都用方舟。只建图，不运行，缺少能力请说明。');
        const turn = page.waitForRequest(request => request.url().endsWith('/turn') && request.method() === 'POST');
        await page.keyboard.press('Enter');
        const request = await turn;
        const input = JSON.parse(request.postData()!);
        assert.equal(input.modelId, modelId);
        await page.waitForSelector('.otv-turn-footer');
        const { session } = await (await fetch(request.url().slice(0, -5))).json();
        const canvas = await store.getCanvas(session.projectId, session.canvasId);
        const jobs = executor.listJobs(session.projectId);
        const last = session.messages.at(-1);
        const result = session.messages.find((msg: { toolEvent?: { tool: string } }) => msg.toolEvent?.tool.endsWith('batch_build_workflow'))?.toolEvent;
        if (evidence) {
          await writeFile(path.join(evidence, scenario + '.json'), JSON.stringify({ input, requests, result,
            reply: last.content, state: session.state, nodes: canvas.nodes.length, edges: canvas.edges.length, jobs: jobs.length }, null, 2));
        }
        assert.equal(session.state, 'idle');
        assert.equal(last.phase, 'final_answer');
        assert.equal(requests.length, native ? 10 : 9);
        assert.ok(requests.every(entry => entry.model === planner && entry.stream));
        assert.equal(requests[rounds - 1].tool, (native ? '' : 'opentv_') + 'batch_build_workflow');
        if (native) assert.match(result.outputPreview, /blockedNodes.*vo_street.*TTS/s);
        if (requests.length > rounds) assert.match(requests[rounds].lastResult!, /blockedNodes.*vo_street.*TTS/s);
        assert.deepEqual([canvas.nodes.length, canvas.edges.length, jobs.length], [5, 3, 0]);
        assert.ok(canvas.nodes.every(node => node.data.status === 'idle' && node.data.providerId === providerId));
        assert.equal(canvas.nodes.find(node => node.id === 'vo_street')?.data.model, undefined);
        const visible = await page.$eval('.otv-assistant-turn', element => element.textContent);
        if (scenario === 'native-10') assert.match(visible, /工具调用上限.*10/);
        else if (!empty) assert.equal(last.content, answer);
        else assert.doesNotMatch(visible, /上限|正在建图/);
        if (scenario === 'native-10' || empty) assert.match(visible, /创建 5 个节点、3 条连线/);
        assert.match(visible, /vo_street/);
        assert.match(visible, /TTS/);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelector('.otv-assistant-turn')?.textContent?.includes('vo_street'));
      } finally {
        if (evidence) await page.screenshot({ path: path.join(evidence, scenario + '.png') });
        await page.close();
      }
    });
  }
});
