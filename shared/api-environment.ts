import { testEndpoints } from './test-endpoints.ts';

export type ApiEnvironment = 'prod' | 'test';

// Rainbow (M1-B, RAI-13): the release build never talks to OpenDesign. The official addresses
// (amr-api / amr-link / open-design.ai / go. / r. / releases. / tracert-analytics.com) are replaced
// as follows; `null` makes the matching feature switch itself off. Original values are listed in
// docs/rainbow/CUSTOMIZATION_LIST.md §2 for the next upstream merge.
//   api, link, web, go -> a name that never resolves (code that still wants a string gets one)
//   prism (template library), releases (skills, updates, remote config), tracert (statistics) -> null
const NO_ENDPOINT = 'https://disabled.invalid';

export const API_ENDPOINTS = {
  prod: {
    api: NO_ENDPOINT,
    link: NO_ENDPOINT,
    web: NO_ENDPOINT,
    go: NO_ENDPOINT,
    prism: null,
    releases: null,
    tracert: null,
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
  return RAINBOW_WEB_HOSTS?.test(hostname) ?? false;
}

// Rainbow: no web address is trusted yet (the official /(^|\.)open-design\.ai\.?$/i is gone).
// Put the Rainbow domain here, e.g. /(^|\.)rainbow\.example\.?$/i, once there is one.
const RAINBOW_WEB_HOSTS: RegExp | null = null;

export function withApiEnvironment(html: string): string {
  return API_ENV === 'test' ? html.replace('<html ', '<html data-api-env="test" ') : html;
}
