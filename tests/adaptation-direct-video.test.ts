import assert from 'node:assert/strict';
import test from 'node:test';
import { configureProduction, directVideoLocked, readProduction, supportsDirectVideo } from '../shared/adapt-production.ts';
import type { AdaptProductionSettings, CanvasEdge, CanvasNode, ModelDescriptor } from '../shared/types.ts';

const model = { id: 'direct', modality: 'video', supportedModes: ['text-to-video'], supportsAudioOutput: true } as ModelDescriptor;
const settings: AdaptProductionSettings = {
  imageModel: 'image', videoModel: model.id, audioModel: 'tts', audioSyncMode: 'native', burnSubtitles: true,
};
const story = {
  characters: ['甲', '乙'].map((name, i) => ({
    id: name, name, role: '', description: '', visualPrompt: 'costume' + i, voiceStyle: 'voice' + i,
  })),
  scenes: [{ id: 's', name: '街', description: '', visualPrompt: 'wet pavement' }],
  shots: [1, 2].map(i => ({
    index: i, sceneId: 's', characterIds: i === 1 ? ['甲', '乙'] : ['乙'], title: '', durationSec: 5, camera: 'medium',
    visualPrompt: 'opening' + i, motionPrompt: 'move' + i, speakerName: '乙', dialogue: i === 1 ? '出发' : '',
  })),
};

function setup() {
  const nodes: CanvasNode[] = [], edges: CanvasEdge[] = [];
  function add(id: string, type: CanvasNode['type']) {
    const node: CanvasNode = { id, type, data: { label: id, nodeType: type, status: 'idle' }, position: { x: 0, y: 0 } };
    nodes.push(node);
    return node;
  }
  const script = add('adapt-script', 'script');
  add('adapt-editor', 'editor');
  script.data.scriptShots = story.shots.map(s => {
    const image = add('adapt-shot-' + s.index + '-img', 'image');
    image.data.status = 'error';
    const video = add('adapt-shot-' + s.index + '-vid', 'video');
    edges.push({ id: 'e' + s.index, source: image.id, target: video.id, targetHandle: 'first_frame' });
    return { ...s, id: 's' + s.index, scene: '街', imageNodeId: image.id, videoNodeId: video.id };
  });
  configureProduction({ nodes, edges }, story, settings);
  return { nodes, edges };
}

test('direct route detaches only the frame inputs, keeps cast, speech, action and restores camera prompts', () => {
  const graph = setup();
  const [,, image, first,, second] = graph.nodes;
  first.data.prompt = 'custom action';
  first.data.mode = 'image-to-video';
  const original = structuredClone(graph.edges);
  const direct = { ...settings, directVideo: true };
  configureProduction(graph, story, direct, model);
  assert.equal(readProduction(graph.nodes).directVideo, true);
  assert.equal(graph.edges.length, 0);
  assert.equal(first.data.mode, 'text-to-video');
  assert.match(first.data.prompt!, /甲：costume0.*乙：costume1.*wet pavement.*opening1.*move1.*voice1.*出发/s);
  assert.doesNotMatch(second.data.prompt!, /costume0/);
  assert.match(second.data.prompt!, /costume1.*opening2.*move2.*只保留环境声/s);
  assert.equal(image.data.status, 'error');
  configureProduction(graph, story, { ...direct, audioSyncMode: 'tts' }, model);
  assert.equal(first.data.generateAudio, false);
  assert.doesNotMatch(first.data.prompt!, /出发/);
  assert.equal(graph.nodes.find(n => n.type === 'audio')?.data.dialogueText, '出发');
  configureProduction(graph, story, settings, model);
  assert.deepEqual(graph.edges, original);
  assert.equal(first.data.prompt, 'custom action');
  assert.equal(first.data.mode, 'image-to-video');
});

test('direct mode rejects uncertain capabilities, wired or paid media and keeps the graph untouched on failure', () => {
  assert.equal(supportsDirectVideo({ ...model, available: false }), false);
  assert.equal(supportsDirectVideo({ ...model, supportedModes: [] }), false);
  const graph = setup();
  const enable = (m?: ModelDescriptor) => configureProduction(graph, story, { ...settings, directVideo: true }, m);
  assert.throws(() => enable(), /文生视频/);
  const custom = structuredClone(graph.edges);
  graph.edges.pop();
  const before = structuredClone(graph);
  assert.throws(() => enable(model), /连线/);
  assert.deepEqual(graph, before);
  graph.edges = custom;
  graph.nodes[2].data.status = 'completed';
  assert.equal(directVideoLocked(graph.nodes), true);
  assert.throws(() => enable(model), /已有画面/);
  graph.nodes[2].data.status = 'idle';
  enable(model);
  graph.nodes[3].data.status = 'completed';
  assert.throws(() => configureProduction(graph, story, settings, model), /已有画面/);
});
