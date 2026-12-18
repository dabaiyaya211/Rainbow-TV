import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { probeMedia } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { fetchAtlasCloudModels } from '../server/providers/atlascloud.ts';
import { loadLocalEnvOnce, ProviderService } from '../server/providers/store.ts';

loadLocalEnvOnce(process.cwd());

describe('OpenDesign TV Stage B Live Provider Gate', () => {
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

  it('detects OpenDesign login via vela and lists OpenDesign models', async (t) => {
    const expectedEmail = process.env.OPENTV_LIVE_TEST_EMAIL?.trim();
    if (!expectedEmail) return t.skip('Set OPENTV_LIVE_TEST_EMAIL to check the signed-in vela account');

    const cfgDir = await makeTempDir('opentv-live-cfg1-');
    const providers = new ProviderService(path.join(cfgDir, 'config.json'));

    const account = await providers.getAccountStatus(true);
    assert.equal(account.connectorInstalled, true, 'vela CLI connector should be detected');
    assert.equal(account.signedIn, true, 'OpenDesign account should be signed in');
    assert.ok(account.email === expectedEmail, 'Signed-in account does not match OPENTV_LIVE_TEST_EMAIL');

    const odModels = await providers.listModels({
      providerId: 'opendesign-account',
      refresh: true,
    });
    assert.ok(odModels.length > 0, `Expected OpenDesign models, got ${odModels.length}`);
  });

  it('fetches live AtlasCloud catalog (~631 models) with key pricing models present', async () => {
    const apiKey = process.env.ATLASCLOUD_API_KEY?.trim();
    assert.ok(apiKey, 'ATLASCLOUD_API_KEY must be loaded from .env.local');

    const models = await fetchAtlasCloudModels({ apiKey, forceRefresh: true });
    assert.ok(models.length >= 600, `Expected >= 600 AtlasCloud models, got ${models.length}`);

    const ids = new Set(models.map((m) => m.id));
    assert.ok(ids.has('deepseek-ai/deepseek-v4.1-flash'), 'missing deepseek-v4.1-flash');
    assert.ok(ids.has('google/nano-banana-3/text-to-image'), 'missing nano-banana-3/text-to-image');
    assert.ok(ids.has('minimax/h3-developer/image-to-video'), 'missing minimax/h3-developer/image-to-video');
    assert.ok(ids.has('alibaba/happywan/image-to-video'), 'missing alibaba/happywan/image-to-video');
  });

  it('generates real AtlasCloud Text LLM output and real Image saved into local project folder', async () => {
    const cfgDir = await makeTempDir('opentv-live-cfg2-');
    const projRoot = await makeTempDir('opentv-live-proj-');

    const providers = new ProviderService(path.join(cfgDir, 'config.json'));
    const store = new ProjectStore(projRoot);

    const { project } = await store.createProject({
      name: 'Live Provider Smoke',
      kind: 'short-drama',
      aspectRatio: '9:16',
    });

    // 1. Live Text LLM call (deepseek-v4.1-flash is a reasoning model, so give >=1024 maxTokens)
    const textRes = await providers.generateText({
      model: 'deepseek-ai/deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: 'You are a concise film director. Reply in 1 short sentence.' },
        { role: 'user', content: 'Describe a cyberpunk rain street shot in 12 words.' },
      ],
      maxTokens: 1024,
      temperature: 0.3,
    });
    assert.ok(textRes.content.trim().length > 5, 'Expected non-empty LLM response');
    assert.equal(textRes.providerId, 'atlascloud');

    // 2. Live Image generation -> save into local project folder
    const imgRes = await providers.generateImage({
      model: 'google/nano-banana-3/text-to-image',
      prompt: 'Neon cyberpunk alley in pouring rain at night, cinematic moody lighting, vertical 9:16 frame',
      aspectRatio: '9:16',
    });
    assert.ok(imgRes.outputs.length >= 1, 'Expected at least 1 generated image');
    const first = imgRes.outputs[0];
    assert.ok(first.buffer.length > 5000, 'Expected non-trivial image bytes');

    const ext = first.mimeType.includes('png')
      ? '.png'
      : first.mimeType.includes('webp')
        ? '.webp'
        : '.jpg';
    const savedAsset = await store.saveAssetBuffer(project.id, {
      buffer: first.buffer,
      filename: `neon-keyframe${ext}`,
      kind: 'image',
      category: 'scene',
      role: 'first_frame',
      mimeType: first.mimeType,
      model: imgRes.modelId,
      source: 'generated',
    });

    const absPath = await store.resolveAssetAbsolutePath(project.id, savedAsset.relativePath);
    assert.ok(existsSync(absPath), 'Generated image file must exist inside local project folder');
    assert.deepEqual(await readFile(absPath), first.buffer);

    const probed = await probeMedia(absPath);
    assert.ok(probed.width > 0 && probed.height > 0, `Expected valid image dimensions, got ${probed.width}x${probed.height}`);
  });
});
