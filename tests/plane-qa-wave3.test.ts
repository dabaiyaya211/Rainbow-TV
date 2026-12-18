import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  clearOpenDesignCaches,
  OpenDesignMediaError,
  parseUnknownRequestState,
  recoverOpenDesignVideo,
  generateOpenDesignVideo,
} from '../server/providers/opendesign.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { resolveTemplateMode } from '../web/src/components/home/templateHelpers.ts';
import type { VideoOrder } from '../shared/types.ts';

describe('Plane QA Wave 3 Regressions (OPEND-7321, OPEND-7325)', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('OPEND-7321: parseUnknownRequestState extracts vwt task_id from structured and plain 409 bodies', () => {
    assert.deepEqual(
      parseUnknownRequestState(
        JSON.stringify({ error: { code: 'request_state_unknown', task_id: 'vwt_81029cde-c8e4-4887-b80d-1cb4da3e34a3' } }),
      ),
      { isUnknownState: true, taskId: 'vwt_81029cde-c8e4-4887-b80d-1cb4da3e34a3' },
    );
    assert.deepEqual(
      parseUnknownRequestState(
        JSON.stringify({ code: 'request_state_unknown', task_id: 'vwt_8f150042-a586-4fdc-9f9e-719b639374f4' }),
      ),
      { isUnknownState: true, taskId: 'vwt_8f150042-a586-4fdc-9f9e-719b639374f4' },
    );
    assert.deepEqual(
      parseUnknownRequestState('request_state_unknown for task vwt_abc123_xyz'),
      { isUnknownState: true, taskId: 'vwt_abc123_xyz' },
    );
    assert.deepEqual(
      parseUnknownRequestState(JSON.stringify({ code: 'request_state_unknown' })),
      { isUnknownState: true, taskId: undefined },
    );
    assert.deepEqual(
      parseUnknownRequestState(JSON.stringify({ code: 'other_conflict' })),
      { isUnknownState: false, taskId: undefined },
    );

    const err = new OpenDesignMediaError(
      'video',
      409,
      JSON.stringify({ code: 'request_state_unknown', task_id: 'vwt_test_409' }),
    );
    assert.match(err.message, /vwt_test_409/);
    assert.match(err.message, /重复下单/);
  });

  it('OPEND-7321: generateOpenDesignVideo recovers HTTP 409 request_state_unknown by polling task_id without duplicate submission', async () => {
    const prevAmrHome = process.env.AMR_HOME;
    const prevApiUrl = process.env.OPENDESIGN_API_URL;
    const amrHome = await makeTempDir('opentv-qa-7321-amr-');
    let postCount = 0;
    let pollCount = 0;
    const taskId = 'vwt_81029cde-c8e4-4887-b80d-1cb4da3e34a3';

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/v1/media/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            {
              id: 'happywan',
              display_name: 'HappyWan',
              categories: ['VIDEO'],
              supported_modes: ['text-to-video'],
              durations: [5],
              resolutions: ['720p'],
            },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/media/videos/tasks') {
        postCount += 1;
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            code: 'request_state_unknown',
            message: 'Upstream submission state unknown',
            task_id: taskId,
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/media/videos/tasks/${taskId}`) {
        pollCount += 1;
        if (pollCount === 1) {
          // First poll still reconciling with 409 request_state_unknown
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'request_state_unknown', task_id: taskId }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: taskId, status: 'succeeded', actual_cost_usd: 0.12 }));
        return;
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/media/videos/tasks/${taskId}/content`) {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(Buffer.from('recovered-mp4-bytes'));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const apiUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await writeFile(
        path.join(amrHome, 'config.json'),
        JSON.stringify({
          profiles: {
            prod: {
              apiUrl,
              linkUrl: `${apiUrl}/link`,
              controlKey: 'test-token',
              runtimeKey: 'test-runtime-token',
              user: { id: 'user-7321', email: 'qa@example.com' },
            },
          },
        }),
      );
      process.env.AMR_HOME = amrHome;
      process.env.OPENDESIGN_API_URL = apiUrl;
      clearOpenDesignCaches();

      const receipts: Array<{ taskId: string; status: string }> = [];
      const progressEvents: Array<{ pct: number; msg?: string }> = [];
      const result = await generateOpenDesignVideo({
        model: 'opendesign:happywan',
        mode: 'text-to-video',
        prompt: 'rainy night neon street',
        duration: 5,
        resolution: '720p',
        workspaceId: 'ws-test',
        onReceipt: async (r) => {
          receipts.push({ taskId: r.taskId, status: r.status });
        },
        onProgress: (pct, msg) => {
          progressEvents.push({ pct, msg });
        },
      });

      assert.equal(postCount, 1, 'must never submit a duplicate POST on 409 request_state_unknown');
      assert.ok(pollCount >= 2, `expected polling across transient 409 until succeeded, got ${pollCount}`);
      assert.equal(result.taskId, taskId);
      assert.equal(result.buffers[0].toString(), 'recovered-mp4-bytes');
      assert.deepEqual(receipts, [
        { taskId, status: 'pending' },
        { taskId, status: 'succeeded' },
      ]);
      assert.ok(progressEvents.some((e) => e.msg?.includes(taskId)));

      // Also verify recoverOpenDesignVideo gracefully leaves order pending on 409 request_state_unknown
      pollCount = 0;
      const pendingOrder: VideoOrder = {
        id: 'job-recover-1',
        taskId,
        workspaceId: 'ws-test',
        accountHash: receipts.length > 0 ? '' : '',
        canvasId: 'c1',
        nodeId: 'n1',
        status: 'pending',
        take: { id: 't1', createdAt: new Date().toISOString(), prompt: 'p', outputAssets: [] },
      };
      // Compute matching accountHash via same sha256([apiUrl, userId])
      const { createHash } = await import('node:crypto');
      pendingOrder.accountHash = createHash('sha256')
        .update(JSON.stringify([apiUrl, 'user-7321']))
        .digest('hex');
      let updatedStatus: string | undefined;
      const firstRecover = await recoverOpenDesignVideo(pendingOrder, { workspaceId: 'ws-test' }, async (s) => {
        updatedStatus = s;
      });
      assert.equal(firstRecover, undefined, '409 request_state_unknown during recover must stay pending without throwing');
      assert.equal(updatedStatus, undefined);
    } finally {
      server.close();
      if (prevAmrHome === undefined) delete process.env.AMR_HOME;
      else process.env.AMR_HOME = prevAmrHome;
      if (prevApiUrl === undefined) delete process.env.OPENDESIGN_API_URL;
      else process.env.OPENDESIGN_API_URL = prevApiUrl;
      clearOpenDesignCaches();
    }
  });

  it('OPEND-7321: retrying a video node with a pending order recovers/backfills without placing a duplicate order', async () => {
    const root = await makeTempDir('opentv-qa-7321-exec-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const { project, canvas } = await store.createProject({ name: 'Retry Guard' });
    const { node } = await store.addNode(project.id, canvas.id, {
      type: 'video',
      position: { x: 0, y: 0 },
      data: {
        label: 'S2 三年前',
        prompt: 'three years ago memory flashback',
        model: 'opendesign:happywan',
        mode: 'text-to-video',
        durationSec: 5,
      },
    });

    const pendingOrder: VideoOrder = {
      id: 'job-old-409',
      taskId: 'vwt_8f150042-a586-4fdc-9f9e-719b639374f4',
      workspaceId: 'ws-1',
      accountHash: 'hash-1',
      canvasId: canvas.id,
      nodeId: node.id,
      status: 'pending',
      take: {
        id: 'take-job-old-409',
        createdAt: new Date().toISOString(),
        modelId: 'opendesign:happywan',
        providerId: 'opendesign-account',
        prompt: 'three years ago memory flashback',
        durationSec: 5,
        resolution: '720p',
        outputAssets: [],
      },
    };
    await store.addProjectCost(project.id, 0, pendingOrder);

    let newVideoSubmissions = 0;
    let gatewayState: 'pending' | 'succeeded' | 'failed' = 'pending';

    const providers: ProviderGatewayLike = {
      async generateText() { return { text: '', model: 'mock' }; },
      async generateImage() { return { outputs: [], model: 'mock' }; },
      async recoverVideo(_order, update) {
        if (gatewayState === 'pending') return undefined;
        if (gatewayState === 'failed') {
          await update('failed');
          return undefined;
        }
        await update('succeeded', 0.15);
        return Buffer.from('backfilled-mp4-video');
      },
      async generateVideo() {
        newVideoSubmissions += 1;
        return {
          outputs: [{ buffer: Buffer.from('fresh-mp4'), mimeType: 'video/mp4' }],
          model: 'opendesign:happywan',
          providerId: 'opendesign-account',
          costUsd: 0.15,
        };
      },
      async generateAudio() { return { outputs: [], model: 'mock' }; },
    };

    const executor = new WorkflowExecutor(store, providers);

    // 1. While still pending on gateway -> refuse duplicate submission with task_id guidance
    await assert.rejects(
      () => executor.runNode(project.id, canvas.id, node.id),
      /vwt_8f150042-a586-4fdc-9f9e-719b639374f4/,
    );
    assert.equal(newVideoSubmissions, 0, 'must not submit duplicate order while previous order is pending');

    // 2. Once gateway reports succeeded -> retrying runNode automatically backfills the original order with 0 duplicate submissions
    gatewayState = 'succeeded';
    const result = await executor.runNode(project.id, canvas.id, node.id);
    assert.equal(newVideoSubmissions, 0, 'must backfill completed order without calling generateVideo');
    assert.equal(result.node.data.status, 'completed');
    assert.equal(result.node.data.outputAssets?.length, 1);
    const updatedProject = await store.getProject(project.id);
    assert.equal(updatedProject.videoOrders?.[0]?.status, 'saved');
  });

  it('OPEND-7325: EditorNode keeps outer empty card selectable (no outer nodrag) and selects itself on inner clicks', async () => {
    const src = await readFile(
      path.resolve(process.cwd(), 'web/src/components/canvas/nodes/EditorNode.tsx'),
      'utf8',
    );
    assert.ok(
      !src.includes('className="otv-editor-empty nodrag"'),
      'otv-editor-empty must not have nodrag on the outer card container so clicking selects the EditorNode',
    );
    assert.ok(src.includes('className="otv-editor-empty"'));
    assert.ok(src.includes('className="otv-editor-templates nodrag"'));
    assert.ok(src.includes('className="otv-editor-card-actions nodrag"'));
    assert.ok(src.includes('const selectNode = useAppStore((s) => s.selectNode);'));
    assert.ok(src.includes('ensureSelected()'));
  });

  it('OPEND-7336: 0-node bundle-less agent-remix templates never resolve as canvas and synthesize a director node on direct instantiation', async () => {
    assert.equal(
      resolveTemplateMode({
        workflowMode: 'agent-remix',
        hasBundle: false,
        nodes: [],
        nodeCount: 0,
        isOfficial: true,
      }),
      'agent-remix',
    );
    assert.equal(
      resolveTemplateMode({
        workflowMode: 'agent-remix',
        hasBundle: true,
        nodes: [],
        nodeCount: 12,
        isOfficial: true,
      }),
      'canvas',
    );

    const root = await makeTempDir('opentv-qa-7336-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const templatesPath = path.join(root, 'templates.json');
    await writeFile(
      templatesPath,
      JSON.stringify([
        {
          id: 'short-reczz28lozmh7kuo',
          name: '《悍妻进门，扶起一屋软骨头》（1-3季）',
          description: '古风喜剧漫剧复刻模板',
          category: 'comic-drama',
          aspectRatio: '9:16',
          tags: ['漫剧'],
          builtin: false,
          workflowMode: 'agent-remix',
          nodeCount: 0,
          creationPrompt: '按古风喜剧短剧风格拆解 4 镜分镜脚本并生成漫剧成片。',
          nodes: [],
          edges: [],
        },
      ]),
    );
    const templateStore = new TemplateStore(templatesPath);
    const { project, canvas } = await templateStore.instantiateProject(store, 'short-reczz28lozmh7kuo');
    assert.equal(canvas.nodes.length, 1, '0-node remix template must synthesize a director node instead of an empty canvas');
    assert.equal(canvas.nodes[0].type, 'director');
    assert.match(canvas.nodes[0].data.prompt ?? '', /古风喜剧短剧/);

    const canvas2 = await templateStore.instantiateCanvas(store, project.id, 'short-reczz28lozmh7kuo');
    assert.equal(canvas2.canvas.nodes.length, 1);
    assert.equal(canvas2.canvas.nodes[0].type, 'director');
  });
});
