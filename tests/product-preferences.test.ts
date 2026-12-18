import assert from 'node:assert/strict';
import { test } from 'node:test';
import manifest from '../packages/opentv/open-design.json' with { type: 'json' };
import { createCanvasSaves } from '../web/src/store/canvasSaves.ts';
import { localPreferences } from '../web/src/store/preferences.ts';

test('standalone migrates each legacy preference once using the product schema', () => {
  const values = new Map<string, string>();
  const preferences = localPreferences({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  });
  const { schemaVersion, legacyKeys } = manifest.od.storage;
  assert.deepEqual(legacyKeys.map(({ key }) => key), [
    'canvasMinimapVisible', 'agent.favorites.v1', 'agent.memory.v1',
    'theme', 'locale', 'userPresets', 'canvasInputMode', 'canvasScrollbarMode',
  ]);
  for (const { key, legacy } of legacyKeys) {
    const destination = `od.${manifest.name}.v${schemaVersion}.${key}`;
    values.set(legacy, 'old');
    assert.equal(preferences.get(key), 'old');
    assert.equal(values.get(destination), 'old');
    assert.ok(!values.has(legacy));
    preferences.set(key, 'new');
    values.set(legacy, 'stale');
    assert.equal(preferences.get(key), 'new');
    assert.equal(values.get(destination), 'new');
  }
});

test('standalone can still read the original value if migration cannot write', () => {
  const preferences = localPreferences({
    getItem: (key) => key === 'opentv.theme' ? 'light' : null,
    setItem() { throw new Error('quota exceeded'); },
    removeItem() { assert.fail('must not discard a preference before writing it'); },
  });
  assert.equal(preferences.get('theme'), 'light');
});

test('unmount waits for the latest canvas edit and cancels failed retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saves = createCanvasSaves();
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  saves.enqueue('canvas', async () => assert.fail('superseded save'));
  saves.enqueue('canvas', async () => {
    calls++;
    await pending.promise;
  });
  let disposed = false;
  const done = saves.dispose().then(() => { disposed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(disposed, false);
  pending.resolve();
  await done;
  assert.equal(disposed, true);

  const offline = createCanvasSaves();
  offline.enqueue('canvas', async () => { calls++; throw new Error('offline'); });
  await assert.rejects(offline.dispose(), /Failed to save canvas/);
  t.mock.timers.tick(60_000);
  assert.equal(calls, 2);
  assert.ok(offline.hasUnsavedChanges());
});

test('a failed or superseded save keeps leave protection until every canvas is saved', async () => {
  const changes: boolean[] = [];
  const saves = createCanvasSaves();
  saves.subscribe(() => changes.push(saves.hasUnsavedChanges()));
  const pending = Promise.withResolvers<void>();
  saves.enqueue('one', () => pending.promise);
  const older = saves.flush('one');
  saves.enqueue('one', async () => { throw new Error('failed'); });
  pending.resolve();
  await older;
  saves.enqueue('two', async () => {});
  await saves.flush('two');
  assert.ok(changes.length && changes.every(Boolean));
  saves.enqueue('one', async () => {});
  await saves.flush('one');
  assert.equal(changes.at(-1), false);
});

test('teardown saves both canvases and waits for a write already started by its timer', async () => {
  const dirty: boolean[] = [];
  const saves = createCanvasSaves();
  saves.subscribe(() => dirty.push(saves.hasUnsavedChanges()));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  saves.enqueue('A', async () => { started.resolve(); await finish.promise; });
  let second = 0;
  saves.enqueue('B', async () => { second++; });
  await started.promise;
  let done = false;
  const disposing = saves.dispose().then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(second, 1);
  assert.equal(done, false);
  assert.equal(dirty.at(-1), true);
  finish.resolve();
  await disposing;
  assert.equal(dirty.at(-1), false);
});
