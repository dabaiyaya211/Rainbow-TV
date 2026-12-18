import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type {
  AccountStatus,
  CanvasNode,
  ModelDescriptor,
  ProviderConfig,
  WorkflowJob,
} from '../shared/types.ts';
import { eventBus } from '../server/events.ts';
import { loadGraphModels } from '../server/projects/account-models.ts';
import { CanvasRevisionConflictError, ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { ProjectWatcher } from '../server/projects/watcher.ts';
import { ProviderService } from '../server/providers/store.ts';
import { computeStructuralCanvasRevision, TurnGuard } from '../server/agents/turn-guard.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { evaluateNodeModelAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';

function makeVideoModel(
  id: string,
  displayName: string,
  providerId: string,
  providerKind: ModelDescriptor['providerKind'],
  available = true,
  disabledReason?: string,
): ModelDescriptor {
  return {
    id,
    name: displayName,
    displayName,
    providerId,
    providerKind,
    modality: 'video',
    categories: ['video'],
    costTier: 'standard',
    available,
    ...(disabledReason ? { disabledReason } : {}),
  };
}

describe('Plane QA Batch B+C Regressions (#7118, #7121, #7177, #7212, #7231, #7256, #7258, #7277, #7291)', () => {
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

  it('#7118: WorkflowExecutor propagates onProgress updates so long video jobs never stay stuck at 10%', async () => {
    const root = await makeTempDir('opentv-qa-7118-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const { project, canvas } = await store.createProject({ name: 'Progress Test' });
    const { node } = await store.addNode(project.id, canvas.id, {
      type: 'video',
      position: { x: 100, y: 100 },
      data: {
        label: '长耗时视频',
        prompt: 'rainy night neon alley tracking shot',
        model: 'opendesign:happywan',
        mode: 'text-to-video',
        durationSec: 5,
      },
    });

    const seenProgress: Array<{ progress: number; message?: string }> = [];
    const unsub = eventBus.subscribe((evt) => {
      if (evt.type === 'job:progress') {
        const payload = evt.payload as { job?: WorkflowJob } | undefined;
        const job = payload?.job;
        if (job && job.nodeId === node.id) {
          seenProgress.push({ progress: job.progress, message: job.message });
        }
      }
    });

    const providers: ProviderGatewayLike = {
      async generateText() {
        return { text: '', model: 'mock' };
      },
      async generateImage() {
        return { outputs: [], model: 'mock' };
      },
      async generateVideo(input) {
        input.onProgress?.(28, '云端生成中 · 45s (28%)');
        input.onProgress?.(64, '云端生成中 · 2分15秒 (64%)');
        input.onProgress?.(92, '视频生成完成，正在下载素材...');
        return {
          outputs: [{ buffer: Buffer.from('fake-mp4-data'), mimeType: 'video/mp4' }],
          model: 'opendesign:happywan',
          providerId: 'opendesign-account',
          costUsd: 0.1,
        };
      },
      async generateAudio() {
        return { outputs: [], model: 'mock' };
      },
    };

    try {
      const executor = new WorkflowExecutor(store, providers);
      await executor.runNode(project.id, canvas.id, node.id);
    } finally {
      unsub();
    }

    assert.ok(
      seenProgress.some((p) => p.progress === 28 && p.message?.includes('45s')),
      `expected 28% progress event, got ${JSON.stringify(seenProgress)}`,
    );
    assert.ok(
      seenProgress.some((p) => p.progress === 64 && p.message?.includes('2分15秒')),
      `expected 64% progress event, got ${JSON.stringify(seenProgress)}`,
    );
    assert.ok(
      seenProgress.some((p) => p.progress === 92),
      `expected 92% download event, got ${JSON.stringify(seenProgress)}`,
    );
  });

  it('#7121: signed-in OpenDesign account without BYOK API keys resolves mode as opendesign, not hybrid', async () => {
    const root = await makeTempDir('opentv-qa-7121-');
    const configPath = path.join(root, 'config.json');
    const service = new ProviderService(configPath);
    const providers = await service.listProviders();
    const anyByokWithKey = providers.some(
      (p) => p.kind !== 'opendesign-account' && p.kind !== 'local-video' && p.hasApiKey,
    );
    assert.equal(anyByokWithKey, false);

    // Verify setActiveWorkspace uses isByokProviderReady rather than checking baseUrl alone
    const storeSource = await readFile(
      path.resolve(process.cwd(), 'server/providers/store.ts'),
      'utf8',
    );
    assert.ok(
      storeSource.includes('providers.some(isByokProviderReady)'),
      'setActiveWorkspace should use isByokProviderReady instead of checking baseUrl alone',
    );
  });

  it('#7177: clearing AtlasCloud BYOK key blocks nodes with prior AtlasCloud takes instead of silently switching to OpenDesign credits', async () => {
    const providers: ProviderConfig[] = [
      {
        id: 'opendesign-account',
        name: 'OpenDesign Cloud',
        kind: 'opendesign-account',
        enabled: true,
        hasApiKey: true,
      },
      {
        id: 'atlascloud',
        name: 'AtlasCloud',
        kind: 'atlascloud',
        enabled: true,
        hasApiKey: false,
      },
    ];
    const odModels: ModelDescriptor[] = [
      makeVideoModel('opendesign:happywan', 'HappyWan', 'opendesign-account', 'opendesign-account', true),
      makeVideoModel(
        'minimax/h3-developer/image-to-video',
        'MiniMax H3',
        'atlascloud',
        'atlascloud',
        false,
        'AtlasCloud API key is missing.',
      ),
    ];
    const accountStatus: AccountStatus = {
      signedIn: true,
      connectorInstalled: true,
      checkedAt: new Date().toISOString(),
      mode: 'opendesign',
      activeWorkspace: { workspaceId: 'ws-1', workspaceName: 'Personal', workspaceType: 'personal' },
      workspaces: [{ workspaceId: 'ws-1', workspaceName: 'Personal', workspaceType: 'personal' }],
    };

    const priorByokNode: CanvasNode = {
      id: 'v-byok',
      type: 'video',
      position: { x: 0, y: 0 },
      data: {
        nodeType: 'video',
        status: 'completed',
        label: '原 AtlasCloud 视频节点',
        model: 'minimax/h3-developer/image-to-video',
        providerId: 'atlascloud',
        mode: 'image-to-video',
        takeHistory: [
          {
            id: 'take-1',
            createdAt: new Date().toISOString(),
            prompt: 'city street at night',
            providerId: 'atlascloud',
            modelId: 'minimax/h3-developer/image-to-video',
            outputAssets: [],
          },
        ],
      },
    };

    const availability = evaluateNodeModelAvailability({
      node: priorByokNode,
      nodeModality: 'video',
      modelId: priorByokNode.data.model!,
      currentModel: odModels[1],
      models: odModels,
      providers,
      accountStatus,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(availability.ready, false);
    assert.equal(availability.kind, 'byok_model_unavailable');
    assert.match(availability.reason, /AtlasCloud/);

    // Backend executor must also pin requiredProviderId='atlascloud' so it cannot silently charge OpenDesign
    const root = await makeTempDir('opentv-qa-7177-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const { project, canvas } = await store.createProject({ name: 'BYOK Lock' });
    const { node } = await store.addNode(project.id, canvas.id, {
      type: 'video',
      position: { x: 0, y: 0 },
      data: {
        label: '原 AtlasCloud 视频节点',
        prompt: 'city street at night',
        mode: 'text-to-video',
        model: 'minimax/h3-developer/text-to-video',
        providerId: 'atlascloud',
        takeHistory: [
          {
            id: 'take-atlas-1',
            createdAt: new Date().toISOString(),
            prompt: 'city street at night',
            providerId: 'atlascloud',
            modelId: 'minimax/h3-developer/text-to-video',
            outputAssets: [],
          },
        ],
      },
    });

    let capturedRequiredProviderId: string | undefined;
    const executor = new WorkflowExecutor(store, {
      async generateText() {
        return { text: '', model: 'mock' };
      },
      async generateImage() {
        return { outputs: [], model: 'mock' };
      },
      async generateVideo(input) {
        capturedRequiredProviderId = input.requiredProviderId;
        throw new Error('AtlasCloud API key is missing.');
      },
      async generateAudio() {
        return { outputs: [], model: 'mock' };
      },
    });

    await assert.rejects(
      () => executor.runNode(project.id, canvas.id, node.id),
      /AtlasCloud API key is missing/,
    );
    assert.equal(capturedRequiredProviderId, 'atlascloud');
  });

  it('#7212: template model substitution updates static model suffix in node label while preserving custom labels', async () => {
    const root = await makeTempDir('opentv-qa-7212-');
    const models: ModelDescriptor[] = [
      makeVideoModel(
        'opendesign:doubao-seedance-2-5-260628',
        'Seedance 2.5',
        'opendesign-account',
        'opendesign-account',
        true,
      ),
    ];
    const fakeProviders = new ProviderService(path.join(root, 'config.json'));
    fakeProviders.getAccountStatus = async () => ({
      signedIn: true,
      connectorInstalled: true,
      checkedAt: new Date().toISOString(),
      mode: 'opendesign',
    });
    fakeProviders.listProviders = async () => [
      {
        id: 'opendesign-account',
        name: 'OpenDesign Cloud',
        kind: 'opendesign-account',
        enabled: true,
        hasApiKey: true,
      },
    ];
    fakeProviders.listModels = async () => models;
    fakeProviders.listModelsWithWarnings = async () => ({ models, warnings: [] });
    const graphModels = await loadGraphModels(fakeProviders);
    assert.ok(graphModels, 'expected graphModels binder');

    const templateData: Partial<CanvasNode['data']> = {
      label: '分镜 1 视频 · H3',
      model: 'minimax/h3-developer/image-to-video',
      mode: 'image-to-video',
    };
    const customData: Partial<CanvasNode['data']> = {
      label: '主角特写慢镜头',
      model: 'minimax/h3-developer/image-to-video',
      mode: 'image-to-video',
    };

    graphModels.bind('video', templateData);
    graphModels.bind('video', customData);
    assert.equal(templateData.model, 'opendesign:doubao-seedance-2-5-260628');
    assert.equal(templateData.label, '分镜 1 视频 · Seedance 2.5');
    assert.equal(customData.model, 'opendesign:doubao-seedance-2-5-260628');
    assert.equal(customData.label, '主角特写慢镜头');
  });

  it('#7231: instantiating A/B dual-model H3 template without H3 in catalog reports the blocked H3 node', async () => {
    const root = await makeTempDir('opentv-qa-7231-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const templates = new TemplateStore(path.join(root, 'templates.json'));
    const { project } = await store.createProject({ name: 'AB Compare' });

    const plusWithoutH3: ModelDescriptor[] = [
      makeVideoModel('opendesign:happywan', 'HappyWan', 'opendesign-account', 'opendesign-account', true),
      makeVideoModel(
        'opendesign:doubao-seedance-2-5-260628',
        'Seedance 2.5',
        'opendesign-account',
        'opendesign-account',
        true,
      ),
      {
        id: 'opendesign:nano-banana-pro',
        name: 'Nano Banana Pro',
        displayName: 'Nano Banana Pro',
        providerId: 'opendesign-account',
        providerKind: 'opendesign-account',
        modality: 'image',
        categories: ['image'],
        costTier: 'standard',
        available: true,
      },
    ];

    const fakeProviders = new ProviderService(path.join(root, 'config.json'));
    fakeProviders.getAccountStatus = async () => ({
      signedIn: true,
      connectorInstalled: true,
      checkedAt: new Date().toISOString(),
      mode: 'opendesign',
    });
    fakeProviders.listProviders = async () => [
      {
        id: 'opendesign-account',
        name: 'OpenDesign Cloud',
        kind: 'opendesign-account',
        enabled: true,
        hasApiKey: true,
      },
    ];
    fakeProviders.listModels = async () => plusWithoutH3;
    fakeProviders.listModelsWithWarnings = async () => ({ models: plusWithoutH3, warnings: [] });

    const result = await templates.instantiateCanvas(
      store,
      project.id,
      'tpl-ab-compare-h3-happywan',
      { providers: fakeProviders },
    );

    const h3Blocked = result.blockedNodes?.find((n) => /h3/i.test(n.label) || /h3/i.test(n.nodeId));
    assert.ok(
      h3Blocked,
      `expected blockedNodes to include unavailable H3 node, got ${JSON.stringify(result.blockedNodes)}`,
    );
    assert.equal(
      result.blockedNodes?.length,
      1,
      `expected only unavailable H3 node to be blocked (available HappyWan/keyframe must not be blocked), got ${JSON.stringify(result.blockedNodes)}`,
    );
    assert.equal(h3Blocked.modality, 'video');
    assert.match(h3Blocked.reason, /OpenDesign/);
  });

  it('#7258: ProjectWatcher.watchProjectsRoot detects new externally created projects and emits project:updated', async () => {
    const root = await makeTempDir('opentv-qa-7258-');
    const projectsRoot = path.join(root, 'projects');
    const store = new ProjectStore(projectsRoot);
    await store.ensureRoot();

    const watcher = new ProjectWatcher(50);
    let updatedEventReceived = false;
    const unsub = eventBus.subscribe((evt) => {
      if (evt.type === 'project:updated') {
        updatedEventReceived = true;
      }
    });

    try {
      await watcher.syncProjects(store);
      watcher.watchProjectsRoot(store, 150);
      const externalStore = new ProjectStore(projectsRoot);
      await externalStore.createProject({ name: 'MCP External Project' });

      const deadline = Date.now() + 3000;
      while (!updatedEventReceived && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(updatedEventReceived, true, 'expected project:updated SSE event for external MCP project');
    } finally {
      unsub();
      watcher.closeAll();
    }
  });

  it('#7277: TurnGuard tolerates transient execution-status drift but still rejects real external edits', async () => {
    const root = await makeTempDir('opentv-qa-7277-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const { project, canvas } = await store.createProject({ name: 'TurnGuard Drift' });
    const { node, canvas: withNode } = await store.addNode(project.id, canvas.id, {
      type: 'text',
      position: { x: 0, y: 0 },
      data: { label: 'N1', prompt: 'initial prompt' },
    });

    const guard = new TurnGuard(
      {
        projectId: project.id,
        canvasId: canvas.id,
        revision: withNode.revision!,
        structuralRevision: computeStructuralCanvasRevision(withNode),
        mode: 'auto',
        selectedNodeIds: [],
        initialNodeIds: [node.id],
        requiredProviderIds: {},
      },
      'wire up canvas',
    );

    // 1. Background job changes ONLY transient status/lastJobId — TurnGuard must tolerate & advance baseline
    await store.updateNode(project.id, canvas.id, node.id, {
      data: { status: 'running', lastJobId: 'job-bg-1' },
    });
    const res = await guard.invoke(store, 'add_node', {}, async () => {
      const added = await store.addNode(
        project.id,
        canvas.id,
        { type: 'image', position: { x: 300, y: 0 }, data: { label: 'N2', prompt: 'hero' } },
        { expectedRevision: guard.binding.revision },
      );
      return { node: added.node, canvasRevision: added.canvas.revision, canvas: added.canvas };
    });
    assert.ok(res.node.id);

    // 2. Genuine external edit changes prompt — TurnGuard MUST still throw CanvasRevisionConflictError
    await store.updateNode(project.id, canvas.id, node.id, {
      data: { prompt: 'edited outside agent' },
    });
    await assert.rejects(
      () =>
        guard.invoke(store, 'update_node', { nodeId: node.id }, async () => {
          return { ok: true };
        }),
      (err: unknown) => err instanceof CanvasRevisionConflictError,
    );
  });

  it('#7291: listProjectAssets excludes boilerplate README.md files while keeping real scripts and media', async () => {
    const root = await makeTempDir('opentv-qa-7291-');
    const store = new ProjectStore(path.join(root, 'projects'));
    const { project } = await store.createProject({ name: 'Asset Filter' });

    const assetsDir = path.join(project.rootDir, 'assets');
    await mkdir(assetsDir, { recursive: true });
    await writeFile(path.join(assetsDir, 'README.md'), '# Project README\n');
    await writeFile(path.join(assetsDir, 'readme.txt'), 'notes\n');
    await writeFile(path.join(assetsDir, 'episode1-script.md'), '# Episode 1\n');
    await writeFile(path.join(assetsDir, 'shot1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const assets = await store.listProjectAssets(project.id);
    const names = assets.map((a) => a.name.toLowerCase());
    assert.ok(!names.includes('readme.md'), `README.md should be excluded, got ${JSON.stringify(names)}`);
    assert.ok(!names.includes('readme.txt'), `readme.txt should be excluded, got ${JSON.stringify(names)}`);
    assert.ok(names.includes('episode1-script.md'), 'real script markdown must remain');
    assert.ok(names.includes('shot1.png'), 'real image asset must remain');
  });

  it('#7256: desktop main process steals macOS app focus and refocuses after restore on second-instance/activate', async () => {
    const mainSource = await readFile(
      path.resolve(process.cwd(), 'desktop/src/main.ts'),
      'utf8',
    );
    assert.ok(mainSource.includes('function focusMainWindow('));
    assert.ok(mainSource.includes('app.focus?.({ steal: true })'));
    assert.ok(mainSource.includes("win.once('restore'"));
    assert.ok(mainSource.includes('win.webContents.focus?.()'));
  });
});
