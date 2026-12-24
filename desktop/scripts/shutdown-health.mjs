import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSessionHealth } from '../src/sessionHealth.ts';
import { createShutdown } from '../src/updates.ts';
import { test } from 'node:test';

// RAI-46: the upstream build carries an error-report address (__OPENTV_SENTRY_DSN__), a Rainbow build carries none.
// The fixture builds the app without the address unless `sentryDsn` is given, so each test covers both situations.
const TEST_DSN = 'https://public@example.invalid/1';

export function testShutdownHealth(desktopFixture) {
  test('diagnostics load the archive only after save confirmation and allow retry after a load failure', async t => {
    let loads = 0;
    const f = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', {
      loadModule(id) {
        if (id === './diagnostic-archive.ts' && ++loads === 1) throw new Error('missing archive chunk');
      },
    });
    f.electron.dialog.showSaveDialog = async () => ({ canceled: true });
    await f.bridge.exportDiagnostics();
    assert.equal(loads, 0);
    const filePath = path.join(f.home, 'diagnostics.zip');
    f.electron.dialog.showSaveDialog = async () => ({ filePath });
    await f.bridge.exportDiagnostics();
    assert.equal(loads, 1);
    assert.deepEqual(f.errors, ['Unable to save diagnostics.']);
    assert.equal(existsSync(filePath), false);
    await f.bridge.exportDiagnostics();
    assert.equal(loads, 2);
    assert.equal(existsSync(filePath), true);
  });

  async function diagnosticsFixture(t, sessionFetch, startup = {}) {
    const sentry = await import('../src/sentry.ts');
    let reporter;
    const mock = {
      ...sentry,
      createReporter(options) {
        // Never fall through to a real Node request, even if the wiring regresses.
        reporter = sentry.createReporter({
          transport: async () => { throw new Error('missing session transport'); },
          ...options, dsn: 'https://public@example.invalid/1', allowed: () => true,
        });
        return reporter;
      },
    };
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      ...startup, sessionFetch, sentryDsn: TEST_DSN, mocks: { './sentry.ts': mock },
    });
    return { ...f, reporter, file: path.join(f.logs, 'sentry', 'stable', 'outbox.json') };
  }

  test('Sentry uses the default Electron session for both PAC and direct routes', async t => {
    const requests = [];
    const f = await diagnosticsFixture(t, async function (url, init) {
      requests.push({ session: this, url, init });
      return new Response(null);
    });
    f.reporter.capture('main', 'startup_failed', { name: 'Error', locations: [] }, 'ABCD-EFGH', true);
    await f.reporter.flush();
    assert.equal(requests.length, 2);
    for (const { session, url, init } of requests) {
      assert.equal(session, f.electron.session.defaultSession);
      assert.equal(url, 'https://example.invalid/api/1/envelope/');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'POST');
      assert.ok(init.signal);
    }
    assert.equal(existsSync(f.file), false);
  });

  test('a stalled proxy never blocks startup or quit and failed envelopes replay without proxy details', async t => {
    const request = Promise.withResolvers();
    const sidecar = Promise.withResolvers();
    let attempts = 0;
    const f = await diagnosticsFixture(t, () => { attempts++; return request.promise; }, { sidecar });
    assert.equal(attempts, 1);
    sidecar.reject(new Error('Sidecar timed out'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.actions, ['flush:1000', 'stop', 'quit']);
    request.reject(new Error('http://private:secret@proxy.invalid'));
    await f.reporter.flush();
    const pending = readFileSync(f.file, 'utf8');
    const event = JSON.parse(pending).queue.find(item => item.type === 'event');
    assert.ok(event);
    assert.doesNotMatch(pending + readFileSync(path.join(f.logs, 'main.log'), 'utf8'), /private|secret|proxy.invalid/);
    const blocked = await diagnosticsFixture(t, async () => new Response(null, { status: 407 }), { previousHome: f.home });
    await blocked.reporter.flush();
    assert.ok(readFileSync(f.file, 'utf8').includes(event.id));
    const delivered = [];
    const retry = await diagnosticsFixture(t, async (_, init) => {
      delivered.push(JSON.parse(init.body.split('\n')[2]));
      return new Response(null);
    }, { previousHome: f.home });
    await retry.reporter.flush();
    assert.equal(delivered.filter(item => item.event_id === event.id).length, 1);
    assert.equal(existsSync(f.file), false);
  });

  test('without an error-report address nothing is sent or queued, and a startup failure raises no error', async t => {
    const requests = [];
    const sentry = await import('../src/sentry.ts');
    let created = 0;
    const mock = { ...sentry, createReporter() { created++; throw new Error('no reporter may be created without an address'); } };
    const sidecar = Promise.withResolvers();
    const f = await desktopFixture(t, 'win32', false, 'silent', {}, 'system', {
      sidecar, sessionFetch: async (url) => { requests.push(url); return new Response(null); }, mocks: { './sentry.ts': mock },
    });
    sidecar.reject(new Error('Sidecar timed out'));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.actions.includes('quit'), 'the failed start still ends cleanly');
    assert.equal(created, 0);
    assert.equal(requests.length, 0);
    assert.equal(existsSync(path.join(f.logs, 'sentry', 'stable', 'outbox.json')), false);
    assert.equal(existsSync(path.join(f.logs, 'sentry', 'stable', 'session.json')), false);
  });

  for (const withAddress of [true, false]) for (const platform of ['win32', 'darwin', 'linux']) {
    test(platform + ' closes both health records synchronously on system shutdown without will-quit' + (withAddress ? '' : ' (no error-report address)'), async t => {
      const sentry = await import('../src/sentry.ts');
      const reporter = {
        ...sentry,
        createReporter: options => sentry.createReporter({
          ...options, dsn: 'https://public@example.invalid/1', allowed: () => true,
          transport: async () => new Response(null, { status: 200 }),
        }),
      };
      const f = await desktopFixture(t, platform, false, 'silent', {}, 'system', withAddress ? { sentryDsn: TEST_DSN, mocks: { './sentry.ts': reporter } } : {});
      f.window.emit('ready-to-show');
      const read = file => JSON.parse(readFileSync(file, 'utf8'));
      const session = path.join(f.logs, 'sentry', 'stable', 'session.json');
      if (withAddress) assert.equal(read(session).end, undefined);
      if (platform === 'win32') f.window.emit('session-end');
      else f.electron.powerMonitor.emit('shutdown');
      const marker = read(f.marker);
      assert.equal(marker.state, 'exited');
      assert.equal(marker.incidentId, f.electron.crashOptions.globalExtra['sentry[tags][incident_id]']);
      assert.ok(Number.isSafeInteger(marker.durationMs));
      if (withAddress) assert.ok(Date.parse(read(session).end));
      else assert.equal(existsSync(session), false, 'no error-report record without an address');
      assert.equal(read(path.join(f.logs, 'session-state.json')).active, false);
      const { createSessionHealth } = await import('../src/sessionHealth.ts');
      let recovery;
      const next = await desktopFixture(t, platform, false, 'silent', {}, 'system', {
        previousHome: f.home,
        mocks: { './sessionHealth.ts': { createSessionHealth: (...args) => {
          const health = createSessionHealth(...args);
          recovery = health.recovered;
          return health;
        } } },
      });
      await recovery;
      const ended = next.healthEvents.find(event => event.event === 'desktop_session_ended');
      assert.equal(ended?.status, 'exited');
      assert.equal(ended.incident_id, marker.incidentId);
      assert.equal(ended.session_duration_ms, marker.durationMs);
      assert.equal(ended.process_role, 'main');
    });
  }
}

test('an immediate startup failure flushes the prior session before quitting', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'opentv-health-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const flushed = [];
  const tracker = {
    isActive: () => true,
    capture: event => events.push(event),
    flush: async () => { flushed.push(events.slice()); },
  };
  const prior = createSessionHealth(tracker, dir, '0.1.3', 'stable');
  prior.windowRevealed();
  prior.loaded();
  prior.end();
  events.length = 0;
  const next = createSessionHealth(tracker, dir, '0.1.4', 'stable');
  await next.failed(new Error('early failure'));
  const order = [];
  const shutdown = createShutdown(async () => { order.push('stop'); }, () => { order.push('quit'); }, assert.fail, {
    report() {}, staged: () => undefined, flush: async () => { order.push('flush'); await tracker.flush(); },
  });
  assert.equal(flushed.length, 0);
  await shutdown.quit();
  assert.deepEqual(order, ['flush', 'stop', 'quit']);
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0].sort(), ['desktop_launch_finished', 'desktop_session_ended']);
});
