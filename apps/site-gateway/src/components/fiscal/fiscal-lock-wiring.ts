/**
 * What main.ts hands the fiscal worker so it can log and report that it is draining under a lock.
 * A function so a test runs the real wiring: main.ts calls exactly this, and a wiring test fails
 * when it stops doing so. (The hook itself is `installHardLock` in components/hard-lock.ts.)
 */

interface LockManagerLike {
  getHardLockState(): Promise<{ isLocked: boolean; reasonCode?: string }>;
}

export function fiscalLockState(
  manager: LockManagerLike
): () => Promise<{ isLocked: boolean; reasonCode?: string }> {
  return () => manager.getHardLockState();
}
