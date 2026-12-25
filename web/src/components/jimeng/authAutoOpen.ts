// RAI-49: decides when the sign-in page may be opened automatically. Rainbow-only file, no React inside so it can be tested.
// Only the hook instance whose `login()` was called may open the page, and only once per sign-in. Other instances
// (the points label on the canvas) and a remounted card never open it by themselves; the "打开授权网页" button is separate.

export interface AutoOpenGate {
  /** Called when this instance starts a sign-in. */
  arm(): void;
  /** Called when the start request came back without a running sign-in (it failed, or a login is not needed). */
  disarm(): void;
  /** Called on every status update. Opens the page at most once per `arm()`. */
  offer(login: { phase?: string; authUrl?: string } | undefined, open: (url: string) => void): void;
}

export function createAutoOpenGate(): AutoOpenGate {
  let armed = false;
  let seenWaiting = false;
  return {
    arm() { armed = true; seenWaiting = false; },
    disarm() { armed = false; seenWaiting = false; },
    offer(login, open) {
      if (!armed) return;
      if (login?.phase === 'waiting') {
        seenWaiting = true;
        if (login.authUrl) { armed = false; seenWaiting = false; open(login.authUrl); }
      } else if (seenWaiting) {
        // This sign-in ended (cancelled, failed, finished) before the page could be opened: stop waiting for it.
        armed = false;
        seenWaiting = false;
      }
      // Before the first "waiting" is seen, an older status (for example an earlier failed attempt) is ignored.
    },
  };
}
