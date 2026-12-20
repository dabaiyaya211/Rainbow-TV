import { testEndpoints } from './test-endpoints.ts';
import tracking from './tracking-config.json' with { type: 'json' };
import { OPENTV_PRISM_PUBLIC_ORIGIN, OPENTV_R2_PUBLIC_ORIGIN } from './prism-templates.ts';
import { rainbowModeEnabled } from './rainbow-config.ts';

export type ApiEnvironment = 'prod' | 'test';

// Rainbow (M1-B, RAI-13): a release build never talks to OpenDesign. With Rainbow mode on (always,
// in a packaged app) the official addresses are replaced as follows; `null` makes the matching
// feature switch itself off:
//   api, link, web, go -> a name that never resolves (code that still wants a string gets one)
//   prism (template library), releases (skills, updates, remote config), tracert (statistics) -> null
// With RAINBOW_MODE=off (development checkout only) the official values come back for upstream tests.
const rainbow = rainbowModeEnabled();
const NO_ENDPOINT = 'https://disabled.invalid';

export const API_ENDPOINTS = {
  prod: {
    api: rainbow ? NO_ENDPOINT : 'https://amr-api.open-design.ai',
    link: rainbow ? NO_ENDPOINT : 'https://amr-link.open-design.ai',
    web: rainbow ? NO_ENDPOINT : 'https://open-design.ai',
    go: rainbow ? NO_ENDPOINT : 'https://go.open-design.ai',
    prism: rainbow ? null : OPENTV_PRISM_PUBLIC_ORIGIN,
    releases: rainbow ? null : OPENTV_R2_PUBLIC_ORIGIN,
    tracert: rainbow ? null : tracking.endpoint,
  },
  test: {
    api: testEndpoints.api,
    link: testEndpoints.link,
    web: testEndpoints.web,
    go: testEndpoints.go,
    prism: testEndpoints.prism,
    releases: null,
    tracert: null,
  },
} as const;

// esbuild supplies a constant for releases and a startup snapshot for candidates.
// The renderer gets the sidecar's selection before any modules or links initialize.
interface DesktopEnvironment {
  testChannel?: boolean;
  environment: ApiEnvironment;
  candidate?: {
    home: string;
    velaHome: string;
    saveSelection: (next: ApiEnvironment) => void;
  };
}
declare const __OPENTV_DESKTOP_ENV__: DesktopEnvironment;
export const desktopEnvironment = typeof __OPENTV_DESKTOP_ENV__ !== 'undefined'
  ? __OPENTV_DESKTOP_ENV__ : undefined;
declare const __OPENTV_MOUNTED__: boolean;

function resolveEnvironment(): ApiEnvironment {
  if (desktopEnvironment) return desktopEnvironment.environment;
  const runtime = typeof document !== 'undefined'
    ? document.documentElement?.dataset?.apiEnv
    : typeof process !== 'undefined' && process.env.OPENTV_API_ENV;
  return runtime === 'test' ? 'test' : 'prod';
}

const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;
export const API_ENV: ApiEnvironment = mounted ? 'prod' : resolveEnvironment();
export const endpoints = mounted ? API_ENDPOINTS.prod : API_ENDPOINTS[API_ENV];

export function isOpenDesignWebUrl(url: URL): boolean {
  if (url.protocol !== 'https:') return false;
  return API_ENV === 'test'
    ? url.origin === endpoints.web || url.origin === endpoints.go
    : isProductionHost(url.hostname);
}

export function isProductionHost(hostname: string): boolean {
  // Rainbow: no web address is trusted yet. Put the Rainbow domain here once there is one.
  if (rainbow) return false;
  return /(^|\.)open-design\.ai\.?$/i.test(hostname);
}

export function withApiEnvironment(html: string): string {
  return API_ENV === 'test' ? html.replace('<html ', '<html data-api-env="test" ') : html;
}
