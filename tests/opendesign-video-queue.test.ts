import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOpenDesignVideoQueueKey,
  OpenDesignVideoQueue,
  parseRetryAfterMs,
} from '../server/providers/opendesign-video-queue.ts';

describe('OpenDesignVideoQueue', () => {
  it('parses Retry-After seconds and HTTP-date headers with strict clamping', () => {
    const now = Date.UTC(2026, 11, 16, 10, 0, 0);
    assert.equal(parseRetryAfterMs(null, 30_000, now), undefined);
    assert.equal(parseRetryAfterMs('', 30_000, now), undefined);
    assert.equal(parseRetryAfterMs('invalid', 30_000, now), undefined);
    assert.equal(parseRetryAfterMs('2', 30_000, now), 2_000);
    assert.equal(parseRetryAfterMs('1.25', 30_000, now), 1_250);
    assert.equal(parseRetryAfterMs('120', 30_000, now), 30_000);
    assert.equal(parseRetryAfterMs('Wed, 16 Dec 2026 10:00:05 GMT', 30_000, now), 5_000);
    assert.equal(parseRetryAfterMs('Wed, 16 Dec 2026 09:59:50 GMT', 30_000, now), 0);
  });

  it('normalizes workspace-scoped and account-fallback bucket keys', () => {
    assert.equal(
      buildOpenDesignVideoQueueKey({ apiUrl: 'https://API.OpenDesign.ai///', workspaceId: ' ws_1 ' }),
      'https://api.opendesign.ai|ws:ws_1',
    );
    assert.equal(
      buildOpenDesignVideoQueueKey({ apiUrl: 'https://api.opendesign.ai', accountHash: 'abc123' }),
      'https://api.opendesign.ai|acct:abc123',
    );
  });

  it('converges learnedLimit 3 -> 1 on a 6-shot burst, preserves FIFO ticket order, and updates aheadCount live', async () => {
    const queue = new OpenDesignVideoQueue({
      initialLimit: 3,
      minLimit: 1,
      maxLimit: 4,
      cloudLagBackoffsMs: [10, 20],
    });
    const bucketKey = 'https://api.test|ws:ws_quota_1';
    const tickets = Array.from({ length: 6 }, () => queue.allocateTicket());
    const startedOrder: number[] = [];
    const aheadHistory = new Map<number, number[]>();
    let remoteActive = 0;

    const runShot = async (idx: number) => {
      let attempt = 0;
      while (true) {
        const permit = await queue.acquire({
          bucketKey,
          ticket: tickets[idx],
          onWaiting: ({ aheadCount }) => {
            const hist = aheadHistory.get(idx) ?? [];
            hist.push(aheadCount);
            aheadHistory.set(idx, hist);
          },
        });
        // Simulate server quota = 1 (shot 0 reaches gateway first; shots 1 & 2 hit 429 while shot 0 is active).
        await new Promise((r) => setTimeout(r, idx === 0 ? 1 : 8 + idx * 2));
        if (remoteActive >= 1) {
          const decision = permit.handleConcurrency429();
          assert.equal(decision.action, 'requeue');
          assert.equal(decision.reason, 'local_overlap');
          attempt += 1;
          assert.ok(attempt <= 3);
          continue;
        }
        remoteActive += 1;
        permit.markAccepted();
        startedOrder.push(idx + 1);
        try {
          await new Promise((r) => setTimeout(r, 20));
        } finally {
          remoteActive -= 1;
          permit.release();
        }
        return;
      }
    };

    await Promise.all(tickets.map((_, idx) => runShot(idx)));

    assert.deepEqual(startedOrder, [1, 2, 3, 4, 5, 6]);
    const snap = queue.getBucketSnapshot(bucketKey);
    assert.equal(snap.activeCount, 0);
    assert.equal(snap.waiterCount, 0);
    assert.equal(snap.learnedLimit, 1);
    assert.equal(snap.completionSeq, 6);
    // Shot 6 (index 5) observed ahead counts stepping down toward 1 before starting.
    const shot6Hist = aheadHistory.get(5) ?? [];
    assert.ok(shot6Hist.length >= 2, `expected live aheadCount updates for shot 6, got ${JSON.stringify(shot6Hist)}`);
    assert.ok(shot6Hist[shot6Hist.length - 1] < shot6Hist[0]);
  });

  it('handles fast local-overlap race when task 1 completes 1ms before task 2 receives 429', async () => {
    const queue = new OpenDesignVideoQueue({
      initialLimit: 3,
      cloudLagBackoffsMs: [5, 10],
    });
    const bucketKey = 'https://api.test|ws:ws_race';
    const p1 = await queue.acquire({ bucketKey });
    const p2 = await queue.acquire({ bucketKey });

    // Task 1 finishes and releases BEFORE task 2 processes its 429 response.
    p1.markAccepted();
    p1.release();

    const decision = p2.handleConcurrency429();
    assert.equal(decision.action, 'requeue');
    assert.equal(decision.reason, 'local_overlap');
    assert.equal(queue.getBucketSnapshot(bucketKey).learnedLimit, 1);

    const retryPermit = await queue.acquire({
      bucketKey,
      ticket: p2.ticket,
      preserveLocalReleaseGrace: decision.preserveLocalReleaseGrace,
    });
    assert.equal(retryPermit.wokenByLocalRelease, true);
    retryPermit.markAccepted();
    retryPermit.release();
  });

  it('grants bounded cloud-lag grace ONLY to waiters woken by a local accepted release, and fails fast on external 429', async () => {
    let nowMs = 1_000_000;
    const queue = new OpenDesignVideoQueue({
      initialLimit: 1,
      cloudLagWindowMs: 10_000,
      cloudLagBackoffsMs: [10, 20],
      cloudLagMaxTotalMs: 50,
      now: () => nowMs,
    });
    const bucketKey = 'https://api.test|ws:ws_grace';

    // 1. Cold-start external 429 -> 0 retries, fail fast immediately (OPEND-7245).
    const coldPermit = await queue.acquire({ bucketKey });
    assert.equal(coldPermit.wokenByLocalRelease, false);
    assert.deepEqual(coldPermit.handleConcurrency429(), { action: 'fail_fast' });

    // 2. Task 1 accepted & releases -> wakes waiting Task 2 -> bounded 2 grace retries.
    const p1 = await queue.acquire({ bucketKey });
    const p2Promise = queue.acquire({ bucketKey });
    p1.markAccepted();
    p1.release();

    const p2 = await p2Promise;
    assert.equal(p2.wokenByLocalRelease, true);

    const d1 = p2.handleConcurrency429({ graceAttempt: 0, graceElapsedMs: 0 });
    assert.equal(d1.action, 'requeue');
    assert.equal(d1.reason, 'cloud_lag_grace');
    assert.equal(d1.delayMs, 10);

    nowMs += 15;
    const p2Retry1 = await queue.acquire({
      bucketKey,
      ticket: p2.ticket,
      preserveLocalReleaseGrace: d1.preserveLocalReleaseGrace,
    });
    const d2 = p2Retry1.handleConcurrency429({ graceAttempt: 1, graceElapsedMs: 15 });
    assert.equal(d2.action, 'requeue');
    assert.equal(d2.reason, 'cloud_lag_grace');
    assert.equal(d2.delayMs, 20);

    nowMs += 25;
    const p2Retry2 = await queue.acquire({
      bucketKey,
      ticket: p2.ticket,
      preserveLocalReleaseGrace: d2.preserveLocalReleaseGrace,
    });
    // Exhausted grace retries -> fail fast.
    assert.deepEqual(p2Retry2.handleConcurrency429({ graceAttempt: 2, graceElapsedMs: 40 }), {
      action: 'fail_fast',
    });

    // 3. Even right after a local completion, a fresh cold-start task that did NOT wait gets 0 grace retries.
    nowMs += 100;
    const coldAfterRelease = await queue.acquire({ bucketKey });
    assert.equal(coldAfterRelease.wokenByLocalRelease, false);
    assert.deepEqual(coldAfterRelease.handleConcurrency429(), { action: 'fail_fast' });
  });

  it('isolates workspaces and recovers learnedLimit only after idle TTL or reset', async () => {
    let nowMs = 500_000;
    const queue = new OpenDesignVideoQueue({
      initialLimit: 3,
      maxLimit: 3,
      recoveryIdleTtlMs: 300_000,
      now: () => nowMs,
    });
    const wsA = 'https://api.test|ws:ws_a';
    const wsB = 'https://api.test|ws:ws_b';

    const a1 = await queue.acquire({ bucketKey: wsA });
    const a2 = await queue.acquire({ bucketKey: wsA });
    // Throttle wsA down to 1.
    const dec = a2.handleConcurrency429();
    assert.equal(dec.action, 'requeue');
    assert.equal(queue.getBucketSnapshot(wsA).learnedLimit, 1);
    // Workspace B remains unaffected at 3.
    assert.equal(queue.getBucketSnapshot(wsB).learnedLimit, 3);

    // Advance 10 minutes while wsA is still busy -> MUST NOT recover mid-burst.
    nowMs += 600_000;
    const aWaiter = queue.acquire({ bucketKey: wsA, ticket: a2.ticket });
    assert.equal(queue.getBucketSnapshot(wsA).learnedLimit, 1);

    a1.markAccepted();
    a1.release();
    const a2Next = await aWaiter;
    a2Next.markAccepted();
    a2Next.release();

    // Now idle for 2 minutes (< 5 min TTL) -> still 1.
    nowMs += 120_000;
    const probe1 = await queue.acquire({ bucketKey: wsA });
    assert.equal(queue.getBucketSnapshot(wsA).learnedLimit, 1);
    probe1.release();

    // Idle for 5+ minutes -> recovers by +1 to 2.
    nowMs += 300_000;
    const probe2 = await queue.acquire({ bucketKey: wsA });
    assert.equal(queue.getBucketSnapshot(wsA).learnedLimit, 2);
    probe2.release();

    // Explicit reset restores initial limit.
    queue.reset(wsA);
    assert.equal(queue.getBucketSnapshot(wsA).learnedLimit, 3);
  });

  it('supports dual abort signals without leaking slots and keeps batchCount ticket at head', async () => {
    const queue = new OpenDesignVideoQueue({ initialLimit: 1 });
    const bucketKey = 'https://api.test|ws:ws_cancel';

    const t1 = queue.allocateTicket();
    const t2 = queue.allocateTicket();
    const t3 = queue.allocateTicket();

    const p1 = await queue.acquire({ bucketKey, ticket: t1 });
    const cancelCtrl = new AbortController();
    const stopQueuedCtrl = new AbortController();

    const p2Promise = queue.acquire({
      bucketKey,
      ticket: t2,
      signal: cancelCtrl.signal,
    });
    const p3Promise = queue.acquire({
      bucketKey,
      ticket: t3,
      queueAbortSignal: stopQueuedCtrl.signal,
    });

    assert.equal(queue.getBucketSnapshot(bucketKey).waiterCount, 2);

    // Abort p2 via user cancel, p3 via workflow stopOnError queue signal.
    cancelCtrl.abort(new Error('user cancelled'));
    stopQueuedCtrl.abort(new Error('sibling failed'));

    await assert.rejects(p2Promise, /user cancelled/);
    await assert.rejects(p3Promise, /sibling failed/);
    assert.equal(queue.getBucketSnapshot(bucketKey).waiterCount, 0);

    // Re-acquiring with batchCount's original t1 stays ahead of a new t4.
    const t4 = queue.allocateTicket();
    const p4Promise = queue.acquire({ bucketKey, ticket: t4 });
    // Release take 1 of t1 and immediately re-acquire take 2 with t1 before p4 steals it.
    // While p1 is still held, enqueue t1's next take? No: simulate another waiter waiting behind t1.
    p1.markAccepted();
    p1.release();
    const p4 = await p4Promise;
    // Queue another t5 behind p4, then t1 (smaller ticket) inserts ahead of t5!
    const t5 = queue.allocateTicket();
    const p5Promise = queue.acquire({ bucketKey, ticket: t5 });
    const p1Take2Promise = queue.acquire({ bucketKey, ticket: t1 });

    const wokenOrder: number[] = [];
    p4.markAccepted();
    p4.release();

    const firstWoken = await p1Take2Promise;
    wokenOrder.push(firstWoken.ticket);
    firstWoken.markAccepted();
    firstWoken.release();

    const secondWoken = await p5Promise;
    wokenOrder.push(secondWoken.ticket);
    secondWoken.markAccepted();
    secondWoken.release();

    assert.deepEqual(wokenOrder, [t1, t5]);
    assert.equal(queue.getBucketSnapshot(bucketKey).activeCount, 0);
    assert.equal(queue.getBucketSnapshot(bucketKey).waiterCount, 0);
  });

  it('never deadlocks on Retry-After: 0 requeue with waiters or when a 429 caller aborts before re-acquiring (Cases B & C)', async () => {
    // 1. Case C (cloud_lag_grace) with Retry-After: 0 while p3 waits: p2 keeps FIFO head, zero deadlock.
    {
      const queue = new OpenDesignVideoQueue({ initialLimit: 1, cloudLagBackoffsMs: [15, 30] });
      const bucketKey = 'https://api.test|ws:deadlock_c_zero';
      const p1 = await queue.acquire({ bucketKey });
      const p2Promise = queue.acquire({ bucketKey });
      const p3Promise = queue.acquire({ bucketKey });

      p1.markAccepted();
      p1.release();
      const p2 = await p2Promise;
      const decision = p2.handleConcurrency429({ retryAfterMs: 0, graceAttempt: 0, graceElapsedMs: 0 });
      assert.equal(decision.action, 'requeue');
      assert.equal(decision.delayMs, 0);

      const p2Retry = queue.acquire({
        bucketKey,
        ticket: p2.ticket,
        preserveLocalReleaseGrace: decision.preserveLocalReleaseGrace,
      });
      const first = await Promise.race([
        p2Retry.then((permit) => ({ who: 'p2', permit })),
        p3Promise.then((permit) => ({ who: 'p3', permit })),
        new Promise<{ who: 'timeout' }>((r) => setTimeout(() => r({ who: 'timeout' }), 300)),
      ]);
      assert.equal(first.who, 'p2');
      if (first.who === 'p2') {
        assert.equal(first.permit.wokenByLocalRelease, true);
        first.permit.markAccepted();
        first.permit.release();
      }
      const p3 = await p3Promise;
      p3.markAccepted();
      p3.release();
      assert.deepEqual(queue.getBucketSnapshot(bucketKey), {
        activeCount: 0,
        learnedLimit: 1,
        waiterCount: 0,
        completionSeq: 3,
      });
    }

    // 2. Case C (cloud_lag_grace) where caller aborts/exhausts retries after handleConcurrency429: p3 must wake.
    for (const retryAfterMs of [undefined, 0]) {
      const queue = new OpenDesignVideoQueue({ initialLimit: 1, cloudLagBackoffsMs: [15, 30] });
      const bucketKey = `https://api.test|ws:deadlock_c_abort_${retryAfterMs ?? 'default'}`;
      const p1 = await queue.acquire({ bucketKey });
      const p2Ctrl = new AbortController();
      const p2Promise = queue.acquire({ bucketKey, signal: p2Ctrl.signal });
      const p3Promise = queue.acquire({ bucketKey });

      p1.markAccepted();
      p1.release();
      const p2 = await p2Promise;
      const decision = p2.handleConcurrency429({ retryAfterMs, graceAttempt: 0, graceElapsedMs: 0 });
      assert.equal(decision.action, 'requeue');
      p2Ctrl.abort(new Error('cancelled before requeue'));
      await assert.rejects(
        async () => queue.acquire({ bucketKey, ticket: p2.ticket, signal: p2Ctrl.signal }),
        /cancelled before requeue/,
      );

      const outcome = await Promise.race([
        p3Promise.then((permit) => ({ who: 'p3', permit })),
        new Promise<{ who: 'timeout' }>((r) => setTimeout(() => r({ who: 'timeout' }), 300)),
      ]);
      assert.equal(outcome.who, 'p3');
      if (outcome.who === 'p3') {
        outcome.permit.markAccepted();
        outcome.permit.release();
      }
    }

    // 3. Case B (fast local-overlap completionSeq race) with Retry-After: 0 and abort-before-reacquire while p3 waits.
    {
      const queue = new OpenDesignVideoQueue({ initialLimit: 2, cloudLagBackoffsMs: [15, 30] });
      const bucketKey = 'https://api.test|ws:deadlock_b_abort';
      const p1 = await queue.acquire({ bucketKey });
      const p2 = await queue.acquire({ bucketKey });
      // p3 has maxConcurrency=1, so p1.release() leaves p3 waiting while p2 is still active;
      // then p2 hits Case B (otherActive=0, completionSeq incremented) with waiters=[p3].
      const p3Promise = queue.acquire({ bucketKey, maxConcurrency: 1 });

      p1.markAccepted();
      p1.release();
      assert.equal(queue.getBucketSnapshot(bucketKey).waiterCount, 1);
      const decision = p2.handleConcurrency429({ retryAfterMs: 0 });
      assert.equal(decision.action, 'requeue');
      assert.equal(decision.reason, 'local_overlap');
      // p2 exhausts retries and does NOT re-call acquire(): deferred drain must wake p3.
      const outcome = await Promise.race([
        p3Promise.then((permit) => ({ who: 'p3', permit })),
        new Promise<{ who: 'timeout' }>((r) => setTimeout(() => r({ who: 'timeout' }), 300)),
      ]);
      assert.equal(outcome.who, 'p3');
      if (outcome.who === 'p3') {
        outcome.permit.markAccepted();
        outcome.permit.release();
      }
    }
  });
});
