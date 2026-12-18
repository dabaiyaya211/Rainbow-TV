import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanvasDocument, ProjectMetadata } from '../shared/types.ts';
import { probeMedia } from '../server/media/ffmpeg.ts';

describe('OpenDesign TV Stage D E2E Drama Deliverables', () => {
  it('verifies Case 1: Short Drama (examples/short-drama-neon-rain) 9:16 final.mp4 + cost-report.json + thumbnails', async () => {
    const dir = path.resolve('examples', 'short-drama-neon-rain');
    assert.ok(existsSync(path.join(dir, 'project.json')), 'missing project.json');
    assert.ok(existsSync(path.join(dir, 'canvases', 'canvas-1.canvas.json')), 'missing canvas-1.canvas.json');
    assert.ok(existsSync(path.join(dir, 'final.mp4')), 'missing final.mp4');
    assert.ok(existsSync(path.join(dir, 'cost-report.json')), 'missing cost-report.json');
    assert.ok(existsSync(path.join(dir, 'thumb-1.png')), 'missing thumb-1.png');
    assert.ok(existsSync(path.join(dir, 'thumb-2.png')), 'missing thumb-2.png');

    const project = JSON.parse(await readFile(path.join(dir, 'project.json'), 'utf8')) as ProjectMetadata;
    assert.equal(project.aspectRatio, '9:16');
    assert.equal(project.kind, 'short-drama');

    const canvas = JSON.parse(
      await readFile(path.join(dir, 'canvases', 'canvas-1.canvas.json'), 'utf8'),
    ) as CanvasDocument;
    assert.ok(canvas.nodes.length >= 6);
    assert.ok(canvas.edges.length >= 5);

    const probed = await probeMedia(path.join(dir, 'final.mp4'));
    assert.equal(probed.hasVideo, true);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.videoCodec, 'h264');
    assert.equal(probed.audioCodec, 'aac');
    assert.ok(probed.durationSec >= 5, `Expected duration >= 5s, got ${probed.durationSec}`);
    assert.ok(probed.height > probed.width, `Expected 9:16 portrait video, got ${probed.width}x${probed.height}`);

    const cost = JSON.parse(await readFile(path.join(dir, 'cost-report.json'), 'utf8')) as {
      actualVideoCostUsd: number;
      seedance25VideoBenchmarkUsd: number;
      videoCostSavingsPercent: number;
    };
    assert.ok(cost.actualVideoCostUsd > 0);
    assert.ok(cost.seedance25VideoBenchmarkUsd > cost.actualVideoCostUsd);
    assert.ok(cost.videoCostSavingsPercent > 50);
  });

  it('verifies Case 2: Motion Comic (examples/comic-drama-cyber-changan) driven by real Local Agent + final.mp4', async () => {
    const dir = path.resolve('examples', 'comic-drama-cyber-changan');
    assert.ok(existsSync(path.join(dir, 'project.json')), 'missing project.json');
    assert.ok(existsSync(path.join(dir, 'canvases', 'canvas-1.canvas.json')), 'missing canvas-1.canvas.json');
    assert.ok(existsSync(path.join(dir, 'final.mp4')), 'missing final.mp4');
    assert.ok(existsSync(path.join(dir, 'cost-report.json')), 'missing cost-report.json');
    assert.ok(existsSync(path.join(dir, 'thumb-1.png')), 'missing thumb-1.png');
    assert.ok(existsSync(path.join(dir, 'thumb-2.png')), 'missing thumb-2.png');

    const sessionsDir = path.join(dir, 'sessions');
    assert.ok(existsSync(sessionsDir), 'missing sessions dir');
    const sessionFiles = (await readdir(sessionsDir)).filter((f) => f.endsWith('.json'));
    assert.ok(sessionFiles.length >= 1, 'Expected at least 1 local agent session JSON');

    const project = JSON.parse(await readFile(path.join(dir, 'project.json'), 'utf8')) as ProjectMetadata;
    assert.equal(project.aspectRatio, '16:9');
    assert.equal(project.kind, 'comic-drama');

    const probed = await probeMedia(path.join(dir, 'final.mp4'));
    assert.equal(probed.hasVideo, true);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.videoCodec, 'h264');
    assert.equal(probed.audioCodec, 'aac');
    assert.ok(probed.durationSec >= 5, `Expected duration >= 5s, got ${probed.durationSec}`);
    assert.ok(probed.width > probed.height, `Expected 16:9 landscape video, got ${probed.width}x${probed.height}`);

    const cost = JSON.parse(await readFile(path.join(dir, 'cost-report.json'), 'utf8')) as {
      drivenByLocalAgent?: string;
      actualVideoCostUsd: number;
      seedance25VideoBenchmarkUsd: number;
    };
    assert.equal(cost.drivenByLocalAgent, 'codex');
    assert.ok(cost.actualVideoCostUsd > 0);
    assert.ok(cost.seedance25VideoBenchmarkUsd > 0);
  });
});
