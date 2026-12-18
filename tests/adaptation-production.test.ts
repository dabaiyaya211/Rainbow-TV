import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptationModels, configureProduction, liveGenre, readProduction } from '../shared/adapt-production.ts';
import type { AdaptProductionSettings, CanvasEdge, CanvasNode, ModelDescriptor } from '../shared/types.ts';

const settings: AdaptProductionSettings = {
  audioSyncMode: 'native', imageModel: 'photo', videoModel: 'live',
  audioModel: 'opendesign:byteplus-tts-2', burnSubtitles: true,
};

const story = {
  characters: [{ id: 'c', name: '小安', role: '主角', voiceStyle: '年轻女声', visualPrompt: '', description: '' }],
  shots: ['等一下！', ''].map((dialogue, i) => ({
    index: i + 1, title: 'test', characterIds: ['c'], sceneId: 's', durationSec: 5,
    visualPrompt: '', motionPrompt: 'She opens the door.', dialogue, camera: '',
  })),
};

function fixture() {
  const nodes: CanvasNode[] = ['script', 'shot-1-vid', 'shot-2-vid', 'editor'].map(name => {
    const type = name.startsWith('shot') ? 'video' : name as 'script' | 'editor';
    return { id: 'adapt-' + name, type, position: { x: 0, y: 0 },
      data: { label: name, nodeType: type, status: 'idle' } };
  });
  nodes[0].data.scriptShots = story.shots.map(s => ({
    ...s, id: 'shot-' + s.index, scene: '邮局', characters: ['小安'], videoNodeId: 'adapt-shot-' + s.index + '-vid',
  }));
  return { nodes, edges: [] as CanvasEdge[] };
}

test('native speech, silent action and TTS are mutually exclusive across model changes', () => {
  const graph = fixture();
  const apply = (next = settings) => configureProduction(graph, story, next);
  apply();
  apply();
  const [, line, silent, editor] = graph.nodes;
  assert.equal(line.data.generateAudio, true);
  assert.match(line.data.prompt!, /小安.*普通话/s);
  assert.match(line.data.prompt!, /年轻女声/);
  assert.equal(line.data.prompt!.split('等一下！').length, 2);
  assert.match(silent.data.prompt!, /只保留环境声/);
  assert.equal(editor.data.keepClipAudio, true);
  assert.equal(editor.data.burnSubtitles, true);
  assert.equal(graph.nodes.length, 4);
  const tts = { ...settings, audioSyncMode: 'tts' as const, burnSubtitles: false };
  apply(tts);
  apply(tts);
  assert.equal(editor.data.keepClipAudio, false);
  assert.equal(line.data.prompt, story.shots[0].motionPrompt);
  assert.equal(graph.nodes.filter(n => n.type === 'audio').length, 1);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.nodes[0].data.scriptShots![0].audioNodeId, graph.edges[0].source);
  apply();
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.nodes[0].data.scriptShots![0].audioNodeId, undefined);
  assert.equal(graph.nodes.length, 4);
});

test('retakes use the saved selection, without rewriting the model of an existing take', () => {
  const graph = fixture();
  configureProduction(graph, story, settings);
  const completed = graph.nodes[1].data;
  completed.status = 'completed';
  completed.outputAssets = [{ id: 'v', kind: 'video', name: 'clip', createdAt: '2026-01-01T00:00:00.000Z', relativePath: 'clip.mp4' }];
  configureProduction(graph, story, { ...settings, videoModel: 'next' });
  assert.equal(completed.model, 'live');
  assert.equal(graph.nodes[2].data.model, 'next');
  assert.equal(readProduction(graph.nodes).videoModel, 'next');
  assert.throws(() => configureProduction(graph, story, { ...settings, audioSyncMode: 'tts' }), /重新开拍/);
});

test('live action changes the rendering style, and speech picker excludes music and unavailable models', () => {
  assert.equal(liveGenre('古风权谋轻喜漫剧'), '古风权谋轻喜真人剧');
  const { audioModel } = adaptationModels([
    { modality: 'audio', id: 'music', supportedModes: ['text-to-music'] },
    { modality: 'audio', id: 'voice', supportedModes: ['text-to-speech'] },
    { modality: 'audio', id: 'tts', available: false },
  ] as ModelDescriptor[]);
  assert.deepEqual(audioModel.map(m => m.id), ['voice']);
});
