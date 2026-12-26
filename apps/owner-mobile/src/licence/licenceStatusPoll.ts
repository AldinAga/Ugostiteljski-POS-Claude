/**
 * Lifts a stale licence banner after the owner renews. Nothing else reads GET /licence/status,
 * and reads stay 200 under a lock, so without this the banner would stay until a write succeeds.
 *
 * The poll only fires the request. Lifting is done by handleResponseSuccess in api/client.ts
 * (VALID or GRACE answer, same session epoch), the one existing mechanism. Never polls while no
 * lock is active, and never while the app is in the background.
 */

export const LICENCE_POLL_MS = 10 * 60 * 1000;

export interface LicencePollDeps {
  /** Fires GET /licence/status; the answer is handled by the API client. */
  poll: () => Promise<unknown>;
  isLocked: () => boolean;
  subscribeLock: (listener: () => void) => () => void;
  /** Calls back with true when the app comes to the foreground, false when it leaves it. */
  subscribeForeground: (listener: (active: boolean) => void) => () => void;
  isForeground: () => boolean;
  intervalMs?: number;
}

export function startLicenceStatusPoll(deps: LicencePollDeps): () => void {
  const every = deps.intervalMs ?? LICENCE_POLL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;

  const fire = () => {
    // A failed poll changes nothing: the lock stays until a real answer lifts it.
    void deps.poll().catch(() => undefined);
  };
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const sync = () => {
    if (deps.isLocked() && deps.isForeground()) {
      if (timer === null) timer = setInterval(fire, every);
    } else {
      stop();
    }
  };

  const offLock = deps.subscribeLock(sync);
  const offFg = deps.subscribeForeground((active) => {
    if (active && deps.isLocked()) fire();
    sync();
  });
  sync();
  // Cold start with a remembered lock: ask now, a renewed account must not wait one interval.
  if (deps.isLocked() && deps.isForeground()) fire();

  return () => {
    stop();
    offLock();
    offFg();
  };
}
