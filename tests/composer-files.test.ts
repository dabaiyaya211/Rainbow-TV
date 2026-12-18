import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from './fixtures/server.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Composer file handling & icon hygiene', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
  });

  it('stores arbitrary uploaded files in assets/files/, rejects empty files, and lists project files', async (t) => {
    const root = await makeTempDir('opentv-composer-files-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(() => handle.close());

    const createRes = await handle.app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'File Upload Test', kind: 'short-drama', aspectRatio: '16:9' }),
    });
    assert.equal(createRes.status, 201);
    const { project } = (await createRes.json()) as { project: { id: string } };

    // Empty upload rejected with 400
    const emptyForm = new FormData();
    emptyForm.append('file', new File([], 'empty.txt', { type: 'text/plain' }));
    const emptyRes = await handle.app.request(`/api/projects/${project.id}/assets`, {
      method: 'POST',
      body: emptyForm,
    });
    assert.equal(emptyRes.status, 400);

    // Non-media PDF / binary upload stored under assets/files/
    const pdfForm = new FormData();
    pdfForm.append(
      'file',
      new File([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')], 'storyboard-brief.pdf', {
        type: 'application/pdf',
      }),
    );
    const pdfRes = await handle.app.request(`/api/projects/${project.id}/assets?wait=1`, {
      method: 'POST',
      body: pdfForm,
    });
    assert.equal(pdfRes.status, 201);
    const { asset: pdfAsset } = (await pdfRes.json()) as {
      asset: { kind: string; relativePath: string };
    };
    assert.equal(pdfAsset.kind, 'other');
    assert.ok(pdfAsset.relativePath.startsWith('assets/files/'), pdfAsset.relativePath);

    // Text/code upload stored under assets/scripts/
    const yamlForm = new FormData();
    yamlForm.append(
      'file',
      new File([Buffer.from('scene: cyber-changan\nshots: 3\n')], 'outline.yaml', {
        type: 'application/yaml',
      }),
    );
    const yamlRes = await handle.app.request(`/api/projects/${project.id}/assets?wait=1`, {
      method: 'POST',
      body: yamlForm,
    });
    assert.equal(yamlRes.status, 201);
    const { asset: yamlAsset } = (await yamlRes.json()) as {
      asset: { kind: string; relativePath: string };
    };
    assert.equal(yamlAsset.kind, 'script');
    assert.ok(yamlAsset.relativePath.startsWith('assets/scripts/'), yamlAsset.relativePath);

    // GET /api/projects/:id/files includes project.json, canvas, and uploaded files
    const listRes = await handle.app.request(`/api/projects/${project.id}/files`);
    assert.equal(listRes.status, 200);
    const { files } = (await listRes.json()) as {
      files: Array<{ relativePath: string; kind: string }>;
    };
    const paths = new Set(files.map((f) => f.relativePath));
    assert.ok(paths.has('project.json'));
    assert.ok(paths.has(pdfAsset.relativePath));
    assert.ok(paths.has(yamlAsset.relativePath));
  });

  it('resolves attachment excerpts, truncates >16KB text files, collects localImagePaths, and blocks path traversal', async (t) => {
    const root = await makeTempDir('opentv-resolve-attachments-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(() => handle.close());

    const { project } = await handle.store.createProject({ name: 'Attachment Context Test' });

    const shortScript = await handle.store.saveAssetBuffer(project.id, {
      buffer: Buffer.from('# Scene 1\nRain falls over Cyber Changan.\n', 'utf8'),
      filename: 'scene1.md',
    });

    const hugeText = `${'A'.repeat(20 * 1024)}\nTAIL_MARKER`;
    const largeScript = await handle.store.saveAssetBuffer(project.id, {
      buffer: Buffer.from(hugeText, 'utf8'),
      filename: 'long-script.txt',
    });

    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ScAAAAASUVORK5CYII=',
      'base64',
    );
    const imageAsset = await handle.store.saveAssetBuffer(project.id, {
      buffer: tinyPng,
      filename: 'hero-frame.png',
      mimeType: 'image/png',
    });

    const resolved = await handle.agentRuntime.resolveMentions(
      project.id,
      project.activeCanvasId,
      'Inspect attached files',
      [],
      [],
      undefined,
      [
        shortScript,
        largeScript,
        imageAsset,
        {
          id: 'evil',
          relativePath: '../../etc/passwd',
          kind: 'other',
          name: 'passwd',
          createdAt: new Date().toISOString(),
        },
      ],
    );

    const joined = resolved.contextLines.join('\n');
    assert.match(joined, /Rain falls over Cyber Changan\./);
    assert.match(joined, /内容已截断/);
    assert.doesNotMatch(joined, /TAIL_MARKER/);
    assert.doesNotMatch(joined, /\/etc\/passwd/);
    assert.equal(resolved.localImagePaths.length, 1);
    assert.ok(resolved.localImagePaths[0].endsWith('.png'));
  });

  it('uses avatars in pickers and consistent reference, command and attachment icons in both composers', async () => {
    const [pickerTsx, agentPanelTsx, homeViewTsx] = await Promise.all([
      readFile(path.join(REPO_ROOT, 'web/src/components/agent/AgentModelPicker.tsx'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'web/src/components/agent/AgentPanel.tsx'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'web/src/components/home/HomeView.tsx'), 'utf8'),
    ]);

    assert.doesNotMatch(pickerTsx, /\bagentMonogram\b/);
    assert.match(pickerTsx, /<AgentAvatar\b/);

    assert.match(agentPanelTsx, /<RiFlowChart\b/);
    assert.match(agentPanelTsx, /aria-expanded=\{mentionOpen\}\s+icon=\{<RiAtLine\b/);
    assert.match(agentPanelTsx, /aria-expanded=\{slashOpen\}\s+icon=\{<RiSlashCommands2\b/);
    assert.match(homeViewTsx, /data-testid="home-mention-btn"\s+icon=\{<RiAtLine\b/);
    assert.match(homeViewTsx, /data-testid="home-slash-btn"\s+icon=\{<RiSlashCommands2\b/);

    for (const composer of [agentPanelTsx, homeViewTsx]) {
      assert.match(composer, /<RiAttachment2\b/);
      assert.match(composer, /<ComposerAttachmentTray\b/);
      assert.match(composer, /\bcollectDroppedFiles\b/);
      assert.match(composer, /\bextractClipboardFiles\b/);
    }
  });
});
