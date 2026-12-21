// Where the customer's Rainbow login token is kept (M1-B, RAI-13).
//
// In the desktop app the token is encrypted with the operating system's safeStorage through the
// same DesktopAccount record the official login used. Outside the desktop app (development server)
// there is no safeStorage, so the token lives in memory only and is gone when the process stops.
// Only the customer's own session token is stored here, never an upstream model key.
import path from 'node:path';
import { DesktopAccount, desktopAccountDir } from './desktop-account.ts';
import { desktopSecrets, type SecretBox } from './desktop-secrets.ts';

export interface RainbowStoredSession {
  apiUrl: string;
  token: string;
}

let store: DesktopAccount<RainbowStoredSession> | undefined;
let storeReady = false;
let session: RainbowStoredSession | null = null;
let loaded = false;

function sessionStore() {
  if (!storeReady) {
    storeReady = true;
    store = desktopSecrets
      ? new DesktopAccount<RainbowStoredSession>(path.join(path.dirname(desktopAccountDir()), 'rainbow-account'), desktopSecrets)
      : undefined;
  }
  return store;
}

/** Tests: use a fake encryption box and a temporary directory, and forget everything in memory. */
export function configureRainbowSessionStore(opts: { dir: string; box: SecretBox } | null) {
  store = opts ? new DesktopAccount<RainbowStoredSession>(opts.dir, opts.box) : undefined;
  storeReady = true;
  session = null;
  loaded = false;
}

/** The saved token for this backend, or '' when signed out. A token for another backend is ignored. */
export async function loadRainbowToken(apiUrl: string): Promise<string> {
  if (!loaded) {
    try {
      session = (await sessionStore()?.read(async () => null)) ?? null;
    } catch {
      // Locked keychain: behave as signed out; the next sign-in reports the real problem.
      session = null;
    }
    loaded = true;
  }
  return session && session.apiUrl === apiUrl ? session.token : '';
}

/** Throws if the token cannot be stored encrypted (the caller must then not keep it). */
export async function saveRainbowToken(apiUrl: string, token: string) {
  await sessionStore()?.save({ apiUrl, token });
  session = { apiUrl, token };
  loaded = true;
}

export async function clearRainbowToken() {
  session = null;
  loaded = true;
  try {
    await sessionStore()?.save(null);
  } catch {
    // Memory is already cleared; a locked keychain cannot hold a token we want to forget.
  }
}
