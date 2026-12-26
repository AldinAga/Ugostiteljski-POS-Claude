import type { FiscalLockState } from './fiscalization.service.js';

/**
 * What main.ts hands the fiscal worker so it can log and report that it is draining under a lock.
 * A function so a test runs the real wiring: main.ts calls exactly this, and a wiring test fails
 * when it stops doing so. (The hook itself is `installHardLock` in components/hard-lock.ts.)
 */

interface LockManagerLike {
  getHardLockState(): Promise<FiscalLockState>;
}

export function fiscalLockState(manager: LockManagerLike): () => Promise<FiscalLockState> {
  return () => manager.getHardLockState();
}

/**
 * The options main.ts builds FiscalizationService with. The door in hard-lock.ts lets
 * POST /fiscal/invoices through only because the service then checks the lock, so the lock is
 * always wired in and a service without it refuses. A test builds the service from this function
 * and proves the behaviour, so dropping either option is caught by what the service does.
 */
export function fiscalServiceOptions(
  manager: LockManagerLike,
  production: boolean,
  now: () => Date
) {
  return {
    production,
    lockState: fiscalLockState(manager),
    lockStateRequired: true,
    // The same (trusted) clock the hard lock writes hard_lock_last_unlocked_at with.
    now,
  };
}
