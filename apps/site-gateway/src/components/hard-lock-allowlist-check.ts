import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import { ALLOWLISTED_ROUTES, DEFAULT_ALLOWLIST, hardLockAllowlist } from './hard-lock.js';

/**
 * ENTITLEMENT_HARD_LOCK_ACTIONS REPLACES the default list when set. These two are the ones whose
 * loss hurts most: without close_order a locked till cannot take payment for an open bill, and
 * without refresh_entitlement it cannot even fetch the licence that would unlock it.
 */
const CRITICAL_ACTIONS = ['close_order', 'refresh_entitlement'];

export interface HardLockAllowlistReport {
  missingDefaults: string[];
  criticalMissing: string[];
  unknown: string[];
}

/** Every action name the lock code recognises, derived from its own tables so it cannot drift. */
function knownActions(): Set<string> {
  return new Set([...DEFAULT_ALLOWLIST, ...ALLOWLISTED_ROUTES.map((r) => r.action)]);
}

/**
 * Compares the effective allow-list (split exactly as hardLockAllowlist splits it) with the
 * default. Pure: it only reports; the lock itself is untouched.
 */
export function checkHardLockAllowlist(
  config: Pick<Config, 'ENTITLEMENT_HARD_LOCK_ACTIONS'>
): HardLockAllowlistReport {
  const effective = new Set(hardLockAllowlist(config));
  const known = knownActions();
  const missingDefaults = DEFAULT_ALLOWLIST.filter((a) => !effective.has(a));
  return {
    missingDefaults,
    criticalMissing: CRITICAL_ACTIONS.filter((a) => !effective.has(a)),
    unknown: [...effective].filter((a) => !known.has(a)),
  };
}

/** One Serbian sentence for the admin page; null when the list is fine. */
export function hardLockAllowlistWarning(
  config: Pick<Config, 'ENTITLEMENT_HARD_LOCK_ACTIONS'>
): string | null {
  const { missingDefaults, unknown } = checkHardLockAllowlist(config);
  if (missingDefaults.length === 0 && unknown.length === 0) return null;
  const parts: string[] = [];
  if (missingDefaults.length > 0) {
    parts.push(`nedostaju ${missingDefaults.join(', ')}`);
  }
  if (unknown.length > 0) {
    parts.push(`nepoznate akcije se ignorišu: ${unknown.join(', ')}`);
  }
  return `Lista dozvoljenih akcija pri zaključavanju je pregažena: ${parts.join('; ')}.`;
}

/**
 * Startup check: logs, never throws and never stops the boot (an operator may have meant it).
 * Quiet when the value is unset, empty, or the default plus extras.
 */
export function logHardLockAllowlist(
  config: Pick<Config, 'ENTITLEMENT_HARD_LOCK_ACTIONS'>,
  logger: Pick<Logger, 'warn' | 'error'>
): void {
  const { missingDefaults, criticalMissing, unknown } = checkHardLockAllowlist(config);
  if (criticalMissing.length > 0) {
    logger.error(
      { missing: criticalMissing },
      `ENTITLEMENT_HARD_LOCK_ACTIONS leaves out ${criticalMissing.join(', ')}: while the licence is locked the till will NOT be able to take payment (close_order) or refresh the licence (refresh_entitlement) and so cannot unlock itself. The gateway starts anyway.`
    );
  }
  if (missingDefaults.length > 0) {
    logger.warn(
      { missing: missingDefaults },
      `ENTITLEMENT_HARD_LOCK_ACTIONS overrides the default allow-list and leaves out ${missingDefaults.join(', ')}: while the licence is locked the till will not be able to take payment, print receipts or refresh the licence for those actions.`
    );
  }
  if (unknown.length > 0) {
    logger.warn(
      { unknown },
      `ENTITLEMENT_HARD_LOCK_ACTIONS contains unknown action names that are ignored: ${unknown.join(', ')} (a typo?).`
    );
  }
}
