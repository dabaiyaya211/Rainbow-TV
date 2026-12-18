import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { ProjectStore } from '../../server/projects/store.ts';
import { turnAuthorization, importTurnFiles, requiresConfirmation } from '../../server/agents/turn-policy.ts';
import { isAgentAssetPath } from '../../shared/agent-import.ts';
import type { CanvasNode } from '../../shared/types.ts';

test('only the current user command grants its targets once on this canvas', () => {
  const ids = ['one', 'two', 'three'];
  const nodes = ids.map(id => ({ id, type: 'video', data: { label: '场景' } })) as CanvasNode[];
  const run = turnAuthorization('帮我生成这三个视频', ids, nodes, 'active');
  assert.equal(run('opentv_run_workflow', {}), false);
  assert.equal(run('opentv_run_node', { nodeId: 'one', canvasId: 'other' }), false);
  assert.equal(run('opentv_delete_node', { nodeId: 'one' }), false);
  assert.equal(run('opentv_run_workflow', { nodeIds: ['one', 'extra'] }), false);
  assert.equal(run('opentv_run_node', { nodeId: 'one' }), true);
  assert.equal(run('opentv_run_node', { nodeId: 'one' }), false);
  assert.equal(run('opentv_run_workflow', { nodeIds: ['two', 'three'] }), true);
  assert.equal(run('opentv_run_node', { nodeId: 'two' }), false);
  const remove = turnAuthorization('删掉这个节点', ['one'], nodes);
  assert.equal(remove('opentv_delete_node', { nodeId: 'two' }), false);
  assert.equal(remove('opentv_delete_node', { nodeId: 'one' }), true);
  assert.equal(remove('opentv_delete_node', { nodeId: 'one' }), false);
  for (const phrase of ['不要删除 one', '删除场景', '删除 one？', '如何删除 one', 'delete one if ready', 'say “delete one”']) {
    assert.equal(turnAuthorization(phrase, ['one'], nodes)('opentv_delete_node', { nodeId: 'one' }), false);
  }
  assert.equal(requiresConfirmation('opentv_build_3d_sculta', {}), true);
  assert.equal(requiresConfirmation('opentv_render_3d_views', { glbRelativePath: 'assets/scene.glb' }), true);
  assert.equal(requiresConfirmation('opentv_stage_update', { presetId: 'scene' }), true);
  assert.equal(requiresConfirmation('opentv_stage_update', { actors: [] }), false);
  assert.equal(requiresConfirmation('opentv_stage_update', { presetId: 'scene', glbRelativePath: 'assets/scene.glb' }), false);
  for (const name of ['export_project', 'stitch_video', 'cancel_job']) {
    assert.equal(requiresConfirmation('opentv_' + name, {}), false);
  }
  assert.equal(requiresConfirmation('opentv_batch_build_workflow', {}), false);
  assert.equal(requiresConfirmation('opentv_batch_build_workflow', { replaceExisting: true }), true);
});

test('reruns require a matching scope and spend the grant once', () => {
  for (const command of ['重新运行工作流', '运行全部节点', 'rerun the workflow', 'run all nodes']) {
    const run = turnAuthorization(command, ['one'], [], 'canvas', 'all');
    assert.equal(run('opentv_run_workflow', { canvasId: 'other', all: true }), false);
    assert.equal(run('opentv_run_workflow', { all: true, nodeIds: ['one'] }), false);
    assert.equal(run('opentv_run_workflow', { all: true }), true);
    assert.equal(run('opentv_run_workflow', { all: true }), false);
    assert.equal(turnAuthorization(command, ['one'], [])('opentv_run_workflow', { all: true }), false);
  }
  const selected = turnAuthorization('重新运行工作流', ['one'], [], 'canvas', 'selected');
  assert.equal(selected('opentv_run_workflow', { all: true }), false);
  assert.equal(selected('opentv_run_workflow', { nodeIds: ['two'] }), false);
  assert.equal(selected('opentv_run_workflow', { nodeIds: ['one'] }), true);
  for (const command of ['不要重新运行工作流', '运行全部节点？', 'do not rerun the workflow']) {
    assert.equal(turnAuthorization(command, [], [], 'canvas', 'all')('opentv_run_workflow', { all: true }), false);
  }
});

test('direct imports copy named files into assets and reject sensitive or linked inputs', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'turn-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(root, 'projects'));
  const { project } = await store.createProject({ name: 'Files' });
  const send = (text: string) => importTurnFiles(store, project.id, text, new AbortController().signal);
  for (const text of ['用 /imagine 风格生成分镜', '/imagine art', 'use /draw to sketch']) {
    assert.equal(await send(text), text);
  }
  for (const dir of ['.gemini', '.hermes', '.pi', '.opencode', '.dsh']) {
    const file = path.join(root, dir, 'notes.md');
    await mkdir(path.dirname(file));
    await writeFile(file, 'private');
    assert.equal(isAgentAssetPath(file), false);
    assert.equal(isAgentAssetPath('C:\\Users\\Author\\' + dir.toUpperCase() + '\\notes.md'), false);
    await assert.rejects(send('import "' + file + '"'), /拖进对话/);
  }
  const file = path.join(root, 'scene one.txt');
  await writeFile(file, 'first');
  assert.equal(await send('不要导入 "' + file + '"'), '不要导入 "' + file + '"');
  const imported = await send('帮我导入 "' + file + '"');
  assert.ok(!imported.includes(root));
  const relative = imported.split('"')[1];
  assert.match(relative, /^assets\//);
  await writeFile(file, 'changed');
  assert.equal(await readFile(path.join(project.rootDir, relative), 'utf8'), 'first');
  assert.ok(isAgentAssetPath('C:/Users/Author/AppData/Local/Temp/scene one.txt'));
  for (const sensitive of ['AppData/Local/Temp/.ssh/key.txt', 'AppData/Local/Tempest/private.txt',
    'AppData/Roaming/Browser/profile.jpg', '.ssh/a.txt', 'Library/Keychains/example.png', 'credentials.txt',
    'Chrome/User Data/profile.jpg', '.aws/config.md', '.env', 'id_rsa', 'config.pem', 'tokens.txt']) {
    assert.equal(isAgentAssetPath(sensitive), false);
    await assert.rejects(send('import "' + path.join(root, sensitive) + '"'), /拖进对话/);
  }
  if (process.platform !== 'win32') {
    await mkdir(path.join(root, '.ssh'));
    await writeFile(path.join(root, '.ssh/private.txt'), 'mock');
    await symlink(path.join(root, '.ssh'), path.join(root, 'linked'));
    await assert.rejects(send('import ' + path.join(root, 'linked/private.txt')), /拖进对话/);
  }
});
