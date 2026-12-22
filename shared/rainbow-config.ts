import { BRAND } from './brand.ts';

// Rainbow distribution switches. Everything a release build decides lives in this one file.
//
// Upstream merge note: this is a Rainbow-only file. Official code never imports it except the
// few places listed in docs/rainbow/CUSTOMIZATION_LIST.md.

/**
 * The Rainbow backend address the desktop client talks to (build-time default).
 * Currently the test backend. When the cloud server is ready, change ONLY this line.
 * The environment variable RAINBOW_API_URL still overrides it (development).
 */
export const RAINBOW_DEFAULT_API_URL = 'http://127.0.0.1:3310';

// The desktop build script defines this as true. A packaged app cannot be switched back by an
// environment variable.
declare const __RAINBOW_RELEASE__: boolean | undefined;
const lockedOn = typeof __RAINBOW_RELEASE__ !== 'undefined' && __RAINBOW_RELEASE__ === true;

/**
 * Release builds only talk to the Rainbow backend. In a development checkout the environment
 * variable RAINBOW_MODE=off gives the unmodified official behavior back (the upstream test suite
 * runs this way, so merging a new official version can be checked against it).
 */
export function rainbowModeEnabled(env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}): boolean {
  // Some tests replace the whole process.env, so the test preload also leaves a global marker.
  // VITE_RAINBOW_MODE=off at web build time is only for the CI browser tests of the upstream UI;
  // a release build never sets it (and the packaged server/desktop is locked on above).
  const buildSetting = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_RAINBOW_MODE;
  const devSetting = env.RAINBOW_MODE ?? (globalThis as { __RAINBOW_DEV_MODE__?: string }).__RAINBOW_DEV_MODE__ ?? buildSetting;
  return lockedOn || devSetting?.trim().toLowerCase() !== 'off';
}

/**
 * Customers bring no keys of their own: the Rainbow account is the only paid channel (plan §2).
 * The BYOK provider settings stay in the code and come back when this is `true`.
 */
export const SHOW_THIRD_PARTY_KEY_ENTRIES: boolean = !rainbowModeEnabled();

/**
 * RAI-35: the text AI features (short-drama breakdown/adaptation, the Agent's default model, the voice
 * assistant's cloud vision) still call the old text gateway, which Rainbow mode never connects. Until the
 * Rainbow backend offers a text model, those entries show "not open during the beta" instead of an error.
 * When the backend is ready, set this to `true` (and wire the text route in server/providers/opendesign.ts).
 */
export const RAINBOW_TEXT_AI_AVAILABLE = false;
export const textAiNotOpen = (): boolean => rainbowModeEnabled() && !RAINBOW_TEXT_AI_AVAILABLE;

/**
 * Online recharge and price pages come with M4. Until then the balance only shows a hint.
 */
export const SHOW_ONLINE_BILLING: boolean = !rainbowModeEnabled();

/**
 * The official GitHub star pill, Discord and Feishu community entries point at OpenDesign's
 * channels (and the star pill calls api.github.com). Off until Rainbow has its own channels.
 */
export const showOfficialCommunityEntries = (): boolean => !rainbowModeEnabled();

/**
 * M1-B2 (RAI-17): upstream promotion entries (announcement/pricing banner, Academy, Challenge) are
 * OpenDesign marketing for OpenDesign's own plans and events. Hidden in Rainbow mode; the pages stay
 * in the code and come back with RAINBOW_MODE=off.
 */
export const showUpstreamPromoEntries = (): boolean => !rainbowModeEnabled();

/**
 * Name of the account/cloud channel in the interface. In Rainbow mode the only channel is the
 * Rainbow account; "OpenDesign Cloud" must never be shown to a Rainbow customer.
 */
export function accountChannelLabel(zh = false): string {
  if (rainbowModeEnabled()) return zh ? 'Rainbow 账户' : 'Rainbow account';
  return zh ? 'OpenDesign 云端账号' : 'OpenDesign Cloud';
}

/**
 * Rewrite upstream wording in a user-facing message (Rainbow mode only): the account is the Rainbow
 * account, and there is no "configure your own key" way out because customers bring no keys.
 */
export function rainbowizeAccountWording(text: string): string {
  if (!rainbowModeEnabled()) return text;
  return text
    // Bring-your-own-key suggestions (Chinese / English)
    .replace(/请配置自带 Key 或换一个可用模型/g, '请换一个可用模型')
    .replace(/[，,]?或在设置里配置自带 Key/g, '')
    .replace(/Configure your own API key in Settings or switch to an available model/g, 'Switch to an available model')
    .replace(/,? or configure your own API key in Settings/g, '')
    .replace(/或在设置里配置自带 Key。?/g, '')
    // Account name
    .replace(/OpenDesign 账号/g, 'Rainbow 账户')
    .replace(/OpenDesign (?:Cloud|GO|Link|workspace)\b/gi, 'Rainbow')
    .replace(/OpenDesign/gi, 'Rainbow')
    // Old product name and the legacy login helper (never shown to Rainbow customers)
    .replace(/OpenTV/g, BRAND.displayName)
    .replace(/\bVela\b/g, 'Rainbow');
}

const BLOCKED_UPSTREAM_HOSTS = [
  /(^|\.)open-design\.ai\.?$/i,
  /(^|\.)opendesign\.tv\.?$/i,
  /(^|\.)tracert-analytics\.com\.?$/i,
  /(^|\.)sentry\.io\.?$/i,
];

/**
 * M1-B2 (RAI-17): last line of defence. In Rainbow mode no request may reach an OpenDesign/OpenTV
 * service, whatever code path asks for it. Used by the legacy account transport (`amrFetch`).
 */
export function isBlockedUpstreamUrl(target: string | URL): boolean {
  if (!rainbowModeEnabled()) return false;
  let url: URL;
  try { url = new URL(target); } catch { return false; }
  if (BLOCKED_UPSTREAM_HOSTS.some(re => re.test(url.hostname))) return true;
  return url.hostname === 'api.github.com' && /^\/repos\/nexu-io\//i.test(url.pathname);
}
