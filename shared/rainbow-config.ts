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

/**
 * Release builds only talk to the Rainbow backend. Set the environment variable RAINBOW_MODE=off
 * to get the unmodified official behavior back (used to compare against upstream).
 */
export function rainbowModeEnabled(env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}): boolean {
  return env.RAINBOW_MODE?.trim().toLowerCase() !== 'off';
}

/**
 * Customers bring no keys of their own: the Rainbow account is the only paid channel (plan §2).
 * The BYOK provider settings stay in the code and come back when this is `true`.
 */
export const SHOW_THIRD_PARTY_KEY_ENTRIES = false;

/**
 * Online recharge and price pages come with M4. Until then the balance only shows a hint.
 */
export const SHOW_ONLINE_BILLING = false;

/**
 * The official GitHub star pill, Discord and Feishu community entries point at OpenDesign's
 * channels (and the star pill calls api.github.com). Off until Rainbow has its own channels.
 */
export const SHOW_OFFICIAL_COMMUNITY_ENTRIES = false;
