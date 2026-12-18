import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createBalancePolling } from '../web/src/components/billing/balancePolling.ts';

function setup(t: TestContext, read = async (_signal: AbortSignal): Promise<number | undefined> => 10, hidden = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const win = Object.assign(new EventTarget(), {
    setTimeout: (fn: () => void, delay: number) => Number(setTimeout(fn, delay)),
    clearTimeout: (id?: number) => clearTimeout(id),
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: (hidden ? 'hidden' : 'visible') as DocumentVisibilityState });
  const calls: number[] = [];
  const polling = createBalancePolling({
    window: win,
    document: doc,
    refresh(signal) {
      calls.push(Date.now());
      return read(signal);
    },
  });
  t.after(polling.dispose);
  return {
    ...polling,
    calls,
    focus: () => win.dispatchEvent(new Event('focus')),
    visible(value: boolean) {
      doc.visibilityState = value ? 'visible' : 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
    },
    async tick(ms = 0) {
      await Promise.resolve();
      t.mock.timers.tick(ms);
      await Promise.resolve();
    },
  };
}

test('polls immediately and every five minutes in the foreground, refreshing on focus and activation', async (t) => {
  const p = setup(t);
  assert.deepEqual(p.calls, [0]);
  await p.tick(299_999);
  assert.deepEqual(p.calls, [0]);
  await p.tick(1);
  p.visible(false);
  p.focus();
  p.refresh();
  await p.tick(600_000);
  assert.deepEqual(p.calls, [0, 300_000]);
  p.visible(true);
  p.focus();
  await p.tick(100);
  p.focus();
  assert.deepEqual(p.calls, [0, 300_000, 900_000, 900_100]);
});

test('checks at fixed offsets from checkout return and resumes ordinary polling', async (t) => {
  const p = setup(t);
  p.markCheckout();
  await p.tick(90_000);
  p.focus();
  for (const ms of [5_000, 10_000, 15_000, 30_000, 300_000]) await p.tick(ms);
  assert.deepEqual(p.calls, [0, 90_000, 95_000, 105_000, 120_000, 150_000, 450_000]);
});

test('a debit on return keeps checking until the delayed credit arrives', async (t) => {
  const balances = [1_000, 900, 2_900];
  const p = setup(t, async () => balances.shift());
  await p.tick();
  p.markCheckout();
  p.focus();
  await p.tick(5_000);
  await p.tick(60_000);
  assert.deepEqual(p.calls, [0, 0, 5_000]);
  await p.tick(240_000);
  assert.deepEqual(p.calls, [0, 0, 5_000, 305_000]);
});

test('failed checks preserve the baseline and an increased balance ends checkout polling', async (t) => {
  const results = [0, undefined, new Error('offline'), 100];
  const p = setup(t, async () => {
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  await p.tick();
  p.markCheckout();
  p.visible(false);
  await p.tick(10_000);
  p.visible(true);
  await p.tick(5_000);
  await p.tick(10_000);
  await p.tick(60_000);
  assert.deepEqual(p.calls, [0, 10_000, 15_000, 25_000]);
});

test('hidden tabs wait, overlapping requests coalesce and disposal aborts pending work', async (t) => {
  const signals: AbortSignal[] = [];
  const p = setup(t, (signal) => {
    signals.push(signal);
    return new Promise<number>((resolve) => signal.addEventListener('abort', () => resolve(42)));
  }, true);
  await p.tick(300_000);
  assert.equal(signals.length, 0);
  p.visible(true);
  p.refresh();
  p.focus();
  assert.equal(signals.length, 1);
  p.visible(false);
  assert.ok(signals[0].aborted);
  p.visible(true);
  p.dispose();
  assert.ok(signals[1].aborted);
  p.focus();
  p.visible(true);
  p.refresh();
  await p.tick(300_000);
  assert.equal(signals.length, 2);
});

test('subsequent activation skips missed checks without restarting the checkout schedule', async (t) => {
  const p = setup(t);
  await p.tick();
  p.markCheckout();
  p.focus();
  await p.tick(5_000);
  p.visible(false);
  await p.tick(20_000);
  p.visible(true);
  await p.tick(5_000);
  await p.tick(30_000);
  p.dispose();
  await p.tick(300_000);
  assert.deepEqual(p.calls, [0, 0, 5_000, 25_000, 30_000, 60_000]);
});
