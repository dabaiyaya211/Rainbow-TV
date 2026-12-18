import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../server/projects/templates.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { getDirectorBranches } from '../shared/canvas-graph.ts';

test('OPEND-7199: rerunning a director preserves earlier edits but schedules only current shots after reload', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-director-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const template = BUILTIN_WORKFLOW_TEMPLATES.find(item => item.id === 'tpl-short-drama-9x16')!;
  const { project, canvas } = await store.createProject({
    name: 'Director', aspectRatio: '9:16',
    initialNodes: template.nodes, initialEdges: template.edges,
  });
  assert.equal(getDirectorBranches(canvas.nodes, canvas.edges), undefined);
  let lastLine = '在码头';
  const executor = new WorkflowExecutor(store, {
    async generateText() {
      const shots = ['你在哪', '', lastLine].map((dialogue, i) => ({ visualPrompt: `Scene ${i + 1}`, dialogue }));
      return { text: JSON.stringify({ shots }), model: 'mock' };
    },
    async generateImage() { throw new Error('Unexpected generation'); },
    async generateVideo() { throw new Error('Unexpected generation'); },
    async generateAudio() { throw new Error('Unexpected generation'); },
  });
  const director = canvas.nodes.find(n => n.type === 'director')!;
  const first = await executor.runNode(project.id, canvas.id, director.id);
  const firstAudio = first.canvas.nodes.find(n => n.data.dialogueText === '在码头')!;
  await store.updateCanvas(project.id, canvas.id, {
    nodes: first.canvas.nodes.map(n => n.id === firstAudio.id ? { ...n, data: { ...n.data, label: 'Keep my edit' } } : n),
  });
  lastLine = '在桥下';
  await executor.runNode(project.id, canvas.id, director.id);
  const { nodes, edges } = await new ProjectStore(root).getCanvas(project.id, canvas.id);
  assert.equal(nodes.length, 24);
  assert.equal(edges.length, 32);
  assert.equal(nodes.find(n => n.id === firstAudio.id)?.data.label, 'Keep my edit');
  const unbound = nodes.map(n => n.type === 'director' ? { ...n, data: { ...n.data, scriptShots: [] } } : n);
  assert.equal(getDirectorBranches(unbound, edges)?.current.size, 0);
  const branches = getDirectorBranches(nodes, edges)!;
  const current = nodes.filter(n => branches.current.has(n.id));
  assert.deepEqual(current.filter(n => n.type === 'audio').map(n => n.data.dialogueText), ['你在哪', '在桥下']);
  assert.equal(branches.other.size, 13);
  assert.ok(branches.other.has(firstAudio.id));
  assert.equal(current.length, 9);
  const editor = current.find(n => n.type === 'editor')!;
  assert.ok(edges.filter(e => e.target === editor.id).every(e => branches.current.has(e.source)));
  const scheduled: string[] = [];
  t.mock.method(executor, 'runNode', async (_project: string, _canvas: string, id: string) => {
    scheduled.push(id);
    return { canvas, node: nodes.find(n => n.id === id), job: { status: 'completed' } };
  });
  await executor.runWorkflow(project.id, canvas.id, { nodeIds: [...branches.current] });
  assert.deepEqual(new Set(scheduled), branches.current);
  assert.equal(scheduled.length, 9);
  assert.equal(scheduled.at(-1), editor.id);

  // A manual cross-branch connection should never pull old dialogue into the current edit.
  const mixed = getDirectorBranches(nodes, [...edges, { id: 'mixed', source: firstAudio.id, target: editor.id }])!;
  assert.ok(!mixed.current.has(editor.id));
  const single = nodes.filter(n => !branches.other.has(n.id));
  const singleEdges = edges.filter(e => !branches.other.has(e.source) && !branches.other.has(e.target));
  assert.deepEqual(getDirectorBranches(single, singleEdges), { current: branches.current, other: new Set() });
  const removed = nodes.filter(n => !branches.current.has(n.id));
  const remainingEdges = edges.filter(e => !branches.current.has(e.source) && !branches.current.has(e.target));
  assert.equal(getDirectorBranches(removed, remainingEdges)?.current.size, 0);
});

test('OPEND-7199: match each director to its own live bindings without guessing by position or label', () => {
  const template = BUILTIN_WORKFLOW_TEMPLATES.find(item => item.id === 'tpl-short-drama-9x16')!;
  const director = template.nodes.find(n => n.type === 'director')!;
  const audio = template.nodes.find(n => n.type === 'audio')!;
  const nodes = ['one', 'two'].flatMap(id => [
    {
      ...director, id,
      data: { ...director.data, scriptShots: [{
        id, index: 1, title: 'Shot', scene: '', visualPrompt: '', durationSec: 5,
        audioNodeId: id + '-voice',
      }] },
    },
    { ...audio, id: id + '-voice' },
    { ...audio, id: id + '-draft' },
  ]);
  const edges = ['one', 'two'].flatMap(source => ['-voice', '-draft'].map(suffix => ({
    id: source + suffix, source, target: source + suffix,
  })));
  const branches = getDirectorBranches([...nodes, { ...audio, id: 'unrelated' }], edges)!;
  assert.deepEqual(branches.current, new Set(['one-voice', 'two-voice']));
  assert.deepEqual(branches.other, new Set(['one-draft', 'two-draft']));
  const rewired = edges.map(e => e.target === 'one-voice' ? { ...e, source: 'two' } : e);
  assert.deepEqual(getDirectorBranches(nodes, rewired)?.current, new Set(['two-voice']));
});

test('OPEND-7199: include stills-only edits but exclude mixed and audio-only edits', () => {
  const { nodes } = BUILTIN_WORKFLOW_TEMPLATES.find(item => item.id === 'tpl-short-drama-9x16')!;
  const director = nodes.find(n => n.type === 'director')!;
  const image = nodes.find(n => n.type === 'image')!;
  const audio = nodes.find(n => n.type === 'audio')!;
  const editor = nodes.find(n => n.type === 'editor')!;
  const shot = {
    id: 'shot', index: 1, title: 'Shot', scene: '', visualPrompt: '', durationSec: 5,
    imageNodeId: image.id, audioNodeId: audio.id,
  };
  const graph = [
    { ...director, data: { ...director.data, scriptShots: [shot] } },
    image, audio, editor, { ...image, id: 'old' },
  ];
  const branches = (...inputs: string[]) => getDirectorBranches(graph, [
    ...[image.id, audio.id, 'old'].map(target => ({ id: target, source: director.id, target })),
    ...inputs.map(source => ({ id: 'edit-' + source, source, target: editor.id })),
  ])!;
  assert.ok(branches(image.id).current.has(editor.id));
  assert.ok(branches(image.id, audio.id).current.has(editor.id));
  assert.ok(branches(image.id, 'old').other.has(editor.id));
  assert.ok(branches(audio.id).other.has(editor.id));
});
