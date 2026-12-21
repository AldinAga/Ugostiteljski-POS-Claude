import axios from 'axios';

/**
 * True when cloud-api refused a guest call because the restaurant's module is off or its licence
 * has lapsed, as opposed to any other failure. What the server actually sends today:
 *  - licence: 402 with body code `subscription_expired` or `no_entitlement` (LicenceGuard);
 *  - module: 403 with NO code, only a message starting "Module '<key>' ..." (ModuleGuard).
 * shortcut: the 403 case matches on message text because the server gives no code; upgrade to
 * the code once cloud-api sends one and drop the message match.
 */
export function isServiceUnavailable(err: unknown): boolean {
  if (!axios.isAxiosError(err)) return false;
  const status = err.response?.status;
  const data = err.response?.data as { code?: unknown; message?: unknown } | undefined;
  if (status === 402)
    return data?.code === 'subscription_expired' || data?.code === 'no_entitlement';
  if (status === 403) {
    return typeof data?.message === 'string' && /^Module '[^']+'/.test(data.message);
  }
  return false;
}
