import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createServer } from './fixtures/server.ts';
import { buildEditorSrt, ffmpegMedia, type MediaProbeResult } from '../server/media/ffmpeg.ts';
import { editorRenderSettings } from '../server/workflows/editor-render.ts';
import type { AssetRef, CanvasNode, CanvasNodeData, ScriptShot } from '../shared/types.ts';

const exec = promisify(execFile);

async function inspectMovie(file: string, burned = false) {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,width,height,r_frame_rate', '-of', 'json', file,
  ]);
  const { streams } = JSON.parse(stdout) as {
    streams: Array<{ codec_name: string; width: number; height: number; r_frame_rate: string }>;
  };
  const video = streams.find(s => s.codec_name === 'h264');
  assert.ok(video);
  const hasTrack = streams.some(s => s.codec_name === 'mov_text');
  const sidecar = file.replace(/\.mp4$/, '.srt');
  assert.equal(existsSync(sidecar), burned || hasTrack);
  let subtitles = '';
  if (burned) {
    assert.equal(hasTrack, false, 'Burned captions must not create a second selectable track');
    subtitles = await readFile(sidecar, 'utf8');
    // The fixture is solid red. Bright pixels in the first cue must come from its white text.
    const { stdout: pixels } = await exec('ffmpeg', [
      '-v', 'error', '-ss', '0.5', '-i', file, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
    ], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 });
    assert.ok(pixels.some(value => value > 180), 'Expected visible captions in the rendered frame');
  } else if (hasTrack) {
    subtitles = (await exec('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-'])).stdout;
    assert.ok(subtitles.trim(), 'Subtitle track must contain captions');
  }
  return { width: video.width, height: video.height, fps: video.r_frame_rate, subtitles };
}

test('OPEND-7206: editor resolution scales square and non-widescreen formats unless dimensions are explicit', () => {
  const editor = { nodeType: 'editor', label: 'Edit', status: 'idle' } as const;
  for (const [aspectRatio, width, height] of [['1:1', 720, 720], ['4:3', 960, 720], ['3:4', 720, 960]] as const) {
    const node = { ...editor, aspectRatio };
    const size = (settings: Partial<CanvasNodeData>) => {
      const output = editorRenderSettings({ ...node, ...settings }, '16:9');
      return [output.width, output.height];
    };
    assert.deepEqual(size({ resolution: '720p' }), [width, height], aspectRatio);
    for (const resolution of ['1080p', '2k', '4k']) {
      assert.deepEqual(size({ resolution }), [width * 1.5, height * 1.5], aspectRatio);
    }
    assert.deepEqual(size({ resolution: '720p', width: 320, height: 240 }), [320, 240]);
  }
});

test('OPEND-7206: card re-stitch preserves node output settings and timed captions', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-restitch-'));
  const handle = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    enableWatcher: false,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { app, executor, store } = handle;
  const { project, canvas } = await store.createProject({ name: 'Re-stitch', aspectRatio: '16:9' });
  const clipPaths = [1, 2, 3].map(i => `assets/videos/shot-${i}.mp4`);
  const first = path.join(project.rootDir, clipPaths[0]);
  await exec('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=2:r=24', '-c:v', 'libx264', first,
  ]);
  const nodes: CanvasNode[] = [];
  for (const [index, rel] of clipPaths.entries()) {
    if (index) await copyFile(first, path.join(project.rootDir, rel));
    const asset = await store.registerExistingAsset(project.id, rel, {
      kind: 'video', category: 'video', name: path.basename(rel), durationSec: 2, source: 'uploaded',
    });
    nodes.push({
      id: `video-${index}`, type: 'video', position: { x: 0, y: index * 100 },
      data: { label: rel, nodeType: 'video', status: 'completed', outputAssets: [asset] },
    });
  }
  const scriptShots: ScriptShot[] = nodes.map((video, i) => ({
    id: `s${i}`, index: i + 1, title: video.id, scene: '', visualPrompt: '', dialogue: `caption ${i + 1}`,
    durationSec: 2, videoNodeId: video.id,
  }));
  nodes.push({
    id: 'script', type: 'script', position: { x: 0, y: 400 },
    data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots },
  });

  async function configure(settings: Partial<CanvasNodeData>) {
    const editor: CanvasNode = {
      id: 'editor', type: 'editor', position: { x: 400, y: 0 },
      data: { label: 'Editor', nodeType: 'editor', status: 'idle', ...settings },
    };
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [...nodes, editor],
      edges: nodes.map(n => ({ id: `edge-${n.id}`, source: n.id, target: editor.id })),
    });
  }

  async function restitch(overrides: Record<string, unknown> = {}, burned = false) {
    const response = await app.request(`/api/projects/${project.id}/canvases/${canvas.id}/stitch?wait=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: 'editor', clipPaths, audioPaths: [], ...overrides }),
    });
    assert.equal(response.status, 200);
    const { asset } = await response.json() as { asset: AssetRef };
    return inspectMovie(path.join(project.rootDir, asset.relativePath), burned);
  }

  await configure({ aspectRatio: '9:16', width: 720, height: 1280, fps: 25 });
  const initial = await executor.runNode(project.id, canvas.id, 'editor');
  const expected = await inspectMovie(path.join(project.rootDir, initial.node.data.outputAssets![0].relativePath));
  assert.deepEqual([expected.width, expected.height, expected.fps], [720, 1280, '25/1']);
  assert.deepEqual(expected.subtitles.match(/\d\d:\d\d:\d\d,\d\d\d(?= -->)/g), [
    '00:00:00,000', '00:00:02,000', '00:00:04,000',
  ]);
  assert.deepEqual(await restitch(), expected);
  assert.deepEqual(await restitch({ aspectRatio: '16:9', resolution: '720p', fps: 24, generateSrt: false }), {
    width: 1280, height: 720, fps: '24/1', subtitles: '',
  });

  await configure({});
  assert.deepEqual(await restitch({ subtitles: [] }), { width: 1920, height: 1080, fps: '24/1', subtitles: '' });

  await configure({ aspectRatio: '4:3', resolution: '720p' });
  assert.deepEqual(await restitch({ burnSubtitles: false }), {
    width: 960, height: 720, fps: '24/1', subtitles: '',
  });
  const timeline = {
    aspectRatio: '4:3', resolution: '720p', fps: 24,
    clips: [{ track: 'video', assetPath: clipPaths[0], startSec: 0, durationSec: 2 }],
    subtitles: [{ id: 'line', text: 'Timeline caption', startSec: 0, endSec: 1 }],
  };
  for (const [saved, request] of [[false, undefined], [false, false], [false, true], [true, false], [true, true]]) {
    const output = await restitch({ timeline: { ...timeline, burnSubtitles: saved }, burnSubtitles: request }, saved && request);
    assert.deepEqual([output.width, output.height], [960, 720]);
    if (saved && request) assert.match(output.subtitles, /Timeline caption/);
    else assert.equal(output.subtitles, '', `saved=${saved}, request=${request}`);
  }

  const manual = await restitch({ burnSubtitles: false, subtitles: [{ startSec: 0, endSec: 1, text: 'Manual' }] });
  assert.match(manual.subtitles, /Manual/);
  assert.doesNotMatch(manual.subtitles, /caption 1/);

  // With the script detached and all shot bindings cleared, an explicit request
  // for automatic captions must not fall back to scanning the whole canvas.
  for (const shot of scriptShots) delete shot.videoNodeId;
  await configure({ width: 160, height: 90 });
  await store.updateCanvas(project.id, canvas.id, {
    edges: nodes.filter(n => n.type === 'video').map(n => ({ id: `edge-${n.id}`, source: n.id, target: 'editor' })),
  });
  assert.equal((await restitch({ generateSrt: true })).subtitles, '');
  assert.deepEqual(await restitch({
    timeline: {
      aspectRatio: '1:1', resolution: '720p', fps: 24, subtitles: [], burnSubtitles: true,
      clips: [{ track: 'video', assetPath: clipPaths[0], startSec: 0, durationSec: 2 }],
    },
  }), { width: 720, height: 720, fps: '24/1', subtitles: '' });
});

test('caption timing reuses source probes and handles unavailable durations without swallowing cancellation', async t => {
  const shots = [{ dialogue: 'Line', durationSec: 4 }];
  const clips = [{ path: 'clip.mp4' }];
  const video = { width: 160, height: 120, hasAudio: true, hasVideo: true };
  const probe = t.mock.method(ffmpegMedia, 'probeMedia', async () => ({ ...video, durationSec: 6, videoDurationSec: 3 }));
  const cache = new Map<string, MediaProbeResult>();
  const srt = await buildEditorSrt([...shots, ...shots], [...clips, ...clips], undefined, cache);
  assert.match(srt, /00:00:03,000 --> 00:00:05,850/);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(cache.get(path.resolve('clip.mp4'))?.videoDurationSec, 3);

  probe.mock.mockImplementation(async () => ({ ...video, durationSec: 0 }));
  assert.match(await buildEditorSrt(shots, clips), /00:00:03,850/);
  probe.mock.mockImplementation(async () => { throw new Error('Probe timeout'); });
  assert.match(await buildEditorSrt(shots, clips), /00:00:03,850/);
  await assert.rejects(buildEditorSrt([{}], clips), /duration for subtitle clip 1/);
  const controller = new AbortController();
  probe.mock.mockImplementation(async () => {
    controller.abort();
    throw new Error('Interrupted');
  });
  await assert.rejects(buildEditorSrt(shots, clips, controller.signal), { name: 'AbortError' });
});

test('editor runs and quick stitches use video duration when metadata is missing and bound captions to the cut', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-caption-timing-'));
  const handle = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { app, executor, store } = handle;
  const { project, canvas } = await store.createProject({ name: 'Caption timing' });
  const relativePath = 'assets/videos/clip.mp4';
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:d=3:r=25',
    '-c:v', 'libx264', path.join(project.rootDir, relativePath)]);
  const asset: AssetRef = { id: 'clip', name: 'clip.mp4', kind: 'video', relativePath, createdAt: project.createdAt };
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      { id: 'video', type: 'video', position: { x: 0, y: 0 },
        data: { label: 'Shot', nodeType: 'video', status: 'completed', outputAssets: [asset] } },
      { id: 'script', type: 'script', position: { x: 0, y: 200 },
        data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: [
          { id: 'line', index: 1, title: 'Shot', videoNodeId: 'video', scene: '', visualPrompt: '',
            durationSec: 3, dialogue: 'A short line' },
        ] } },
      { id: 'editor', type: 'editor', position: { x: 400, y: 0 },
        data: { label: 'Editor', nodeType: 'editor', status: 'idle', aspectRatio: '4:3', resolution: '720p', fps: 25 } },
    ],
    edges: [{ id: 'video-edit', source: 'video', target: 'editor' }],
  });
  const stitch = async (options = {}) => {
    const response = await app.request(`/api/projects/${project.id}/canvases/${canvas.id}/stitch?wait=1`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: 'editor', ...options }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).asset as AssetRef;
  };
  const run = await executor.runNode(project.id, canvas.id, 'editor');
  for (const output of [run.node.data.outputAssets![0], await stitch()]) {
    const movie = await inspectMovie(path.join(project.rootDir, output.relativePath));
    assert.match(movie.subtitles, /00:00:00,000 --> 00:00:02,850\r?\nA short line/);
  }

  const manual = await stitch({ subtitles: [
    { startSec: 2.9, endSec: 5, text: 'Last frame' },
    { startSec: 4, endSec: 6, text: 'Past the cut' },
  ] });
  const file = path.join(project.rootDir, manual.relativePath);
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', file]);
  const { streams } = JSON.parse(stdout) as { streams: { codec_type: string; duration: string }[] };
  const duration = (type: string) => Number(streams.find(s => s.codec_type === type)?.duration);
  assert.ok(duration('subtitle') <= duration('video'), stdout);
  const srt = await readFile(file.replace(/\.mp4$/, '.srt'), 'utf8');
  assert.match(srt, /Last frame/);
  assert.doesNotMatch(srt, /Past the cut/);
});

test('storyboard captions follow exported video order and measured durations instead of draft timings', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-storyboard-timing-'));
  const handle = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { app, store } = handle;
  const { project, canvas } = await store.createProject({ name: 'Storyboard timing' });
  const paths = ['assets/videos/a.mp4', 'assets/videos/b.mp4'];
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:d=3:r=25',
    '-c:v', 'libx264', path.join(project.rootDir, paths[0])]);
  await copyFile(path.join(project.rootDir, paths[0]), path.join(project.rootDir, paths[1]));
  const nodes: CanvasNode[] = paths.map((relativePath, i) => ({
    id: 'v' + i, type: 'video', position: { x: 0, y: i * 100 },
    data: { nodeType: 'video', label: 'Video', status: 'completed', outputAssets: [
      { id: 'a' + i, kind: 'video', name: path.basename(relativePath), relativePath, createdAt: project.createdAt },
    ] },
  }));
  const shots = nodes.map((node, i) => ({
    id: 's' + i, index: i + 1, title: node.id, videoNodeId: node.id, scene: '', visualPrompt: '',
    durationSec: 5, dialogue: 'Line ' + i,
  }));
  nodes.push({ id: 'script', type: 'script', position: { x: 200, y: 0 },
    data: { nodeType: 'script', label: 'Script', status: 'completed', scriptShots: shots } });
  await store.updateCanvas(project.id, canvas.id, { nodes, edges: [] });
  const response = await app.request(`/api/projects/${project.id}/canvases/${canvas.id}/stitch?wait=1`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clipPaths: [paths[1], paths[0]], audioPaths: [], generateSrt: true,
      resolution: '720p', fps: 25, aspectRatio: '4:3' }),
  });
  assert.equal(response.status, 200);
  const { asset } = await response.json() as { asset: AssetRef };
  const movie = await inspectMovie(path.join(project.rootDir, asset.relativePath));
  assert.match(movie.subtitles, /00:00:00,000 --> 00:00:02,850\r?\nLine 1/);
  assert.match(movie.subtitles, /00:00:03,000 --> 00:00:05,850\r?\nLine 0/);
});

test('timeline export resolves video and audio in their source projects and rejects unsafe paths', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-source-clips-'));
  const handle = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    enableWatcher: false,
    canAccessProject: (req, id) => req.headers.get('x-hidden-project') !== id,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { app, store } = handle;
  const { project, canvas } = await store.createProject({ name: 'Edit' });
  const { project: footage } = await store.createProject({ name: 'Footage' });
  const { project: music } = await store.createProject({ name: 'Music' });
  const video = { track: 'video', assetPath: 'assets/shot.mp4', sourceProjectId: footage.id, startSec: 0, durationSec: 1 };
  const audio = { track: 'audio-bgm', assetPath: 'assets/music.wav', sourceProjectId: music.id, startSec: 0, durationSec: 1 };
  const videoPath = path.join(footage.rootDir, video.assetPath);
  const audioPath = path.join(music.rootDir, audio.assetPath);
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x90:d=1', '-c:v', 'libx264', videoPath]);
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', audioPath]);

  const stitch = (clips: typeof video[], hidden = '') => app.request(`/api/projects/${project.id}/canvases/${canvas.id}/stitch?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hidden-project': hidden },
    body: JSON.stringify({ timeline: { aspectRatio: '16:9', resolution: '720p', fps: 24, clips, subtitles: [] } }),
  });
  for (const hidden of [footage.id, music.id]) {
    assert.equal((await stitch([video, audio], hidden)).status, 404);
  }
  // Non-canonical IDs must not pass an access check then normalize to a denied project.
  assert.equal((await stitch([{ ...video, sourceProjectId: footage.id + ' ' }], footage.id)).status, 404);
  assert.ok((await stitch([{ ...video, sourceProjectId: '', assetPath: videoPath }])).status >= 400);
  const response = await stitch([video, audio]);
  assert.equal(response.status, 200);
  const { asset } = await response.json() as { asset: AssetRef };
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path.join(project.rootDir, asset.relativePath),
  ]);
  assert.deepEqual(stdout.trim().split(/\s+/).sort(), ['audio', 'video']);
  assert.ok((await stitch([{ ...video, sourceProjectId: music.id, assetPath: videoPath }])).status >= 400);
  assert.ok((await stitch([video, { ...audio, sourceProjectId: footage.id, assetPath: audioPath }])).status >= 400);
  assert.ok((await stitch([{ ...video, assetPath: 'assets/../assets/shot.mp4' }])).status >= 400);
});

for (const prefix of ['/api', '/api/opentv']) {
  test(prefix + ' authorizes the owning project before probing media', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-probe-'));
    const accesses: string[] = [];
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      enableWatcher: false,
      canAccessProject: (req, id) => {
        accesses.push(id);
        return req.headers.get('x-workspace') === 'owner';
      },
    });
    t.after(async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });
    const { app, store } = handle;
    const { project } = await store.createProject({ name: 'Footage' });
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', path.join(project.rootDir, 'assets/clip.wav')]);
    const resolve = t.mock.method(store, 'resolveAssetAbsolutePath');
    const url = `${prefix}/projects/${project.id}/media/probe?path=assets/clip.wav`;
    assert.equal((await app.request(url)).status, 404);
    assert.equal(resolve.mock.callCount(), 0);
    const response = await app.request(url, { headers: { 'x-workspace': 'owner' } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).durationSec, 2);
    assert.deepEqual(accesses, [project.id, project.id]);
  });
}

test('editor stitch, node and workflow runs reject inaccessible upstream media before path resolution', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-editor-access-'));
  const handle = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    enableWatcher: false,
    canAccessProject: (req, id) => req.headers.get('x-hidden-project') !== id,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { app, store } = handle;
  const { project: source } = await store.createProject({ name: 'Footage' });
  const { project, canvas } = await store.createProject({ name: 'Edit' });
  const nodes: CanvasNode[] = (['video', 'audio'] as const).map(kind => ({
    id: kind, type: kind, position: { x: 0, y: 0 },
    data: { label: kind, nodeType: kind, status: 'completed', outputAssets: [{
      id: kind, kind, sourceProjectId: source.id, name: kind, createdAt: source.createdAt,
      relativePath: kind === 'video' ? 'assets/shot.mp4' : 'assets/music.wav',
    }] },
  }));
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [...nodes, {
      id: 'edit', type: 'editor', position: { x: 400, y: 0 },
      data: { label: 'Edit', nodeType: 'editor', status: 'idle' },
    }],
    edges: nodes.map(n => ({ id: n.id, source: n.id, target: 'edit' })),
  });
  const resolve = t.mock.method(store, 'resolveAssetAbsolutePath');
  for (const [route, body] of [
    ['stitch', { nodeId: 'edit' }], ['nodes/edit/run', {}], ['run', { nodeIds: ['edit'], stopOnError: true }],
  ] as const) {
    const response = await app.request(`/api/projects/${project.id}/canvases/${canvas.id}/${route}?wait=1`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hidden-project': source.id },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, route);
    assert.equal(resolve.mock.callCount(), 0, route);
  }

  const session = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id, mode: 'auto' });
  for (const [tool, args] of [['run_node', { nodeId: 'edit' }], ['run_workflow', { nodeIds: ['edit'] }]] as const) {
    await assert.rejects(handle.agentRuntime.executeNativeTool(session, tool, args));
    assert.equal(resolve.mock.callCount(), 0, tool);
    const rpc = await app.request('/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hidden-project': source.id },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'opentv_' + tool, arguments: { projectId: project.id, canvasId: canvas.id, ...args } },
      }),
    });
    assert.equal((await rpc.json()).result.isError, true, tool);
    assert.equal(resolve.mock.callCount(), 0, tool);
  }
});
