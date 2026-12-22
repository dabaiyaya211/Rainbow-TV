import { request } from 'node:http';
import { rainbowModeEnabled } from '../../shared/rainbow-config.ts';
import { RAINBOW_OPS_ORIGIN } from '../../shared/rainbow-ops.ts';
import { isAutomatedTestRuntime, isTelemetryForceDisabled } from '../../shared/tracking-guards.ts';

const events = new Set([
  'startup', 'login_success', 'generation_submitted', 'generation_success', 'generation_failure',
  'main_crash', 'renderer_crash', 'gpu_crash', 'sidecar_crash', 'uncaught_exception', 'unhandled_rejection',
]);

function post(body: string) {
  const outgoing = request(RAINBOW_OPS_ORIGIN + '/v1/events', {
    agent: false, method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(1500),
  }, response => response.destroy());
  outgoing.on('error', () => outgoing.destroy());
  outgoing.end(body);
}

export function createRainbowReports(version: string, consent: () => unknown, env: NodeJS.ProcessEnv, send = post) {
  const enabled = rainbowModeEnabled(env) && !isAutomatedTestRuntime(env) && !isTelemetryForceDisabled(env)
    && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version);
  let ready = false;
  let startupSent = false;
  function report(event: string) {
    if (event === 'startup' && startupSent) return;
    if (!ready || !events.has(event) || consent() !== true) return;
    send(JSON.stringify({ event, version }));
    if (event === 'startup') startupSent = true;
  }
  return {
    message(reason: string) {
      if (reason !== 'allow' && reason !== 'block') return report(reason);
      ready = enabled && reason === 'allow';
      if (ready) report('startup');
    },
    fault(role: string, reason: string, fatal: boolean) {
      if (reason === 'unhandled_rejection') report(reason);
      if (reason === 'uncaught_exception' || reason === 'window_error') report('uncaught_exception');
      if (fatal && reason !== 'health_check_failed') report(role + '_crash');
    },
  };
}
