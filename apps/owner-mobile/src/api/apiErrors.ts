import { isOfflineError } from '../utils/freshness';
import { licenceLockCode } from '../licence/licenceLock';

export type ApiErrorKind =
  | 'licence_locked'
  | 'not_entitled'
  | 'forbidden'
  | 'unauthorized'
  | 'rate_limited'
  | 'offline'
  | 'server'
  | 'unknown';

/**
 * ModuleGuard's three 403 texts (apps/cloud-api/src/common/guards/module.guard.ts).
 * Matching the message is deliberate: a PermissionGuard 403 is also 403, and
 * telling a manager "not in your plan" when they simply lack a permission
 * would send them to buy something that would not help.
 */
const NOT_ENTITLED = [
  /is not entitled for this tenant/,
  /requires dependency .* which is not entitled/,
  /is disabled for this tenant by central override/,
];

export function classifyApiError(err: unknown): ApiErrorKind {
  if (!err || typeof err !== 'object') return 'unknown';
  const e = err as {
    isAxiosError?: boolean;
    response?: { status?: number; data?: { message?: unknown } };
  };
  const status = e.response?.status;
  if (status === undefined) return e.isAxiosError && isOfflineError(err) ? 'offline' : 'unknown';
  if (status === 401) return 'unauthorized';
  // Before the 403 branch: a licence refusal is not a permission problem and not a plan limit.
  if (licenceLockCode(err)) return 'licence_locked';
  if (status === 403) {
    const msg = e.response?.data?.message;
    return typeof msg === 'string' && NOT_ENTITLED.some((re) => re.test(msg))
      ? 'not_entitled'
      : 'forbidden';
  }
  // The login/discover throttle; worth its own message so a locked-out owner
  // does not keep retrying a password that may well be correct.
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'unknown';
}
