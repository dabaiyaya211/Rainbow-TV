import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRainbowReports } from '../desktop/src/rainbowReports.ts';
import { GenerationTrace } from '../server/generation-tracking.ts';
import { ProviderService } from '../server/providers/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';

const env = { RAINBOW_MODE: 'on' };
const version = '0.1.3';

test('legacy flags never opt in; decline, grant and withdrawal survive unrelated saves and restart', async context => {
  const root = await mkdtemp(join(tmpdir(), 'rainbow-reports-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  const service = new ProviderService(config);
  await writeFile(config, JSON.stringify({ settings: { telemetryEnabled: true, diagnosticsEnabled: true, rainbowReports: 'true' } }));
  assert.equal((await service.getUserSettings()).rainbowReports, undefined);
  for (const rainbowReports of [false, true, false]) {
    await service.updateUserSettings({ rainbowReports });
    await service.updateUserSettings({ telemetryEnabled: true });
    assert.equal((await new ProviderService(config).getUserSettings()).rainbowReports, rainbowReports);
  }
});

test('first consent sends startup once in this launch, even after an initial privacy block', () => {
  for (const initial of ['allow', 'block']) {
    let choice: boolean | undefined;
    const sent: string[] = [];
    const reports = createRainbowReports(version, () => choice, env, body => sent.push(body));
    reports.message(initial);
    reports.message('login_success');
    assert.deepEqual(sent, []);
    choice = true;
    reports.message('allow');
    assert.deepEqual(sent, [JSON.stringify({ event: 'startup', version })]);
    reports.message('allow');
    reports.message('startup');
    assert.equal(sent.length, 1);
  }
});

test('declining keeps startup and other events silent across settings reads', () => {
  const reports = createRainbowReports(version, () => false, env, () => assert.fail());
  reports.message('block');
  reports.message('allow');
  reports.message('login_success');
  reports.fault('renderer', 'crashed', true);
});

test('only fresh, explicitly permitted events reach transport; no queue or raw fault details', () => {
  const sent: string[] = [];
  let choice: unknown;
  const reports = createRainbowReports(version, () => choice, env, body => sent.push(body));
  reports.message('allow');
  for (choice of [undefined, null, false, 'true', 1]) reports.message('login_success');
  choice = true;
  reports.message('allow');
  reports.message('secret/path');
  reports.message('login_success');
  reports.fault('renderer', '/private', true);
  reports.fault('main', 'unhandled_rejection', false);
  choice = false;
  reports.fault('main', 'uncaught_exception', true);
  choice = true;
  reports.message('block');
  reports.message('generation_success');
  reports.message('allow');
  assert.deepEqual(sent, ['startup', 'login_success', 'renderer_crash', 'unhandled_rejection'].map(event => JSON.stringify({ event, version })));
});

test('no bootstrap, automation, opt-out, DNT, invalid version or upstream mode prevents sending', () => {
  for (const override of [{ CI: 'true' }, { NODE_TEST_CONTEXT: 'child' }, { DO_NOT_TRACK: '1' }, { OPENTV_TELEMETRY: '0' }, { RAINBOW_MODE: 'off' }]) {
    const reports = createRainbowReports(version, () => true, { ...env, ...override }, () => assert.fail());
    reports.message('allow');
    reports.message('login_success');
  }
  createRainbowReports('0.1.3-secret', () => true, env, () => assert.fail()).message('allow');
  createRainbowReports(version, () => true, env, () => assert.fail()).message('login_success');
});

test('generation emits one submission and at most one terminal category without model or error', async () => {
  const events: string[] = [];
  const tracker = new OpenTvTracker({ env: { CI: 'true' }, rainbowReport: event => events.push(event) });
  for (const outcome of ['success', 'failure', 'cancelled'] as const) {
    const trace = new GenerationTrace(tracker, { workId: 'private' });
    trace.start({});
    trace.finish({ outcome, model: 'private', error: new Error('private') });
    trace.finish({ outcome });
  }
  await tracker.shutdown();
  assert.deepEqual(events, ['generation_submitted', 'generation_success', 'generation_submitted', 'generation_failure', 'generation_submitted']);
});
