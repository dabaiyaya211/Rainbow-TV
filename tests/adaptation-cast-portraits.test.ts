import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../web/src/api/job-poll.ts';
import { portraitError, runPortraitQueue } from '../web/src/components/remake/cast-portraits.ts';

const guard = () => ({ current: null as AbortController | null });

test('portrait generation stops on the first failure, keeps prior choices and retries only on request', async () => {
  const lock = guard();
  const sent: number[] = [];
  const saved: number[] = [];
  const error = new ApiError('当前生图模型不可用，请更换模型。', 502, { code: 'PORTRAIT_FAILED' });
  const failure = await runPortraitQueue(lock, [1, 2, 3, 4], async id => {
    sent.push(id);
    if (id === 2) throw error;
    return id;
  }, (_, id) => saved.push(id));
  assert.deepEqual(sent, [1, 2]);
  assert.deepEqual(saved, [1]);
  assert.deepEqual(failure, { item: 2, error, remaining: 2 });
  await runPortraitQueue(lock, [2], async id => id, (_, id) => saved.push(id));
  assert.deepEqual(saved, [1, 2]);
  assert.equal(lock.current, null);
});

test('single and batch clicks share one synchronous guard in either order', async () => {
  for (const first of [[1], [1, 2]]) {
    const lock = guard();
    const pending = Promise.withResolvers<number>();
    const sent: number[] = [];
    const active = runPortraitQueue(lock, first, async id => {
      sent.push(id);
      return pending.promise;
    }, () => {});
    const next = first.length === 1 ? [1, 2] : [1];
    assert.equal(await runPortraitQueue(lock, next, async id => sent.push(id), () => {}), undefined);
    assert.deepEqual(sent, [1]);
    pending.resolve(1);
    await active;
    assert.deepEqual(sent, first);
  }
});

test('moving away drops delayed results and prevents new portrait requests', async () => {
  const lock = guard();
  const sent: string[] = [];
  const accepted: string[] = [];
  const active = runPortraitQueue(lock, ['A', 'B'], async id => { sent.push(id); return id; },
    (_, id) => accepted.push(id));
  lock.current?.abort();
  await active;
  assert.deepEqual(sent, ['A']);
  assert.deepEqual(accepted, []);
  assert.equal(lock.current, null);
});

test('show localized portrait errors without leaking provider diagnostics', () => {
  const localized = '当前生图模型不可用，请更换模型。';
  assert.equal(portraitError(new ApiError(localized, 502, { code: 'PORTRAIT_FAILED' })), localized);
  assert.equal(portraitError(new ApiError(localized, 429, { code: 'PORTRAIT_BUSY' })), localized);
  for (const message of ['Could not generate the cast portrait. Check the image provider.',
    '请求失败 HTTP 400: provider_error', '调用失败 Bearer secret', '失败 {"data":"private"}', '请访问 https://example.org']) {
    assert.notEqual(portraitError(new ApiError(message, 502, { code: 'PORTRAIT_FAILED' })), message);
  }
  assert.notEqual(portraitError(new ApiError(localized, 500, { code: 'OTHER' })), localized);
  assert.match(portraitError(new TypeError('fetch failed')), /角色库/);
});
