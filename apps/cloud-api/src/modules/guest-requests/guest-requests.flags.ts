/**
 * Call-waiter v2 (close after acknowledge, cooldown) ships dark. Read per call, not at boot, so a
 * test or an operator flipping the env var and restarting sees it without a code path caching it.
 * Anything but the literal string 'true' is off.
 */
export function isCallWaiterV2Enabled(): boolean {
  return process.env.CALL_WAITER_V2_ENABLED === 'true';
}

/** Spec section 6: the same table cannot call again for this long after a waiter took the request. */
export const CALL_WAITER_COOLDOWN_MS = 60_000;
