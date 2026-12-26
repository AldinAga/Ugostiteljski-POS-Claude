import axios from 'axios';

/**
 * True when cloud-api refused a guest call because the restaurant's module is off or its licence
 * is locked, as opposed to any other failure. What the server sends:
 *  - licence: ANY 402 (LicenceGuard). The code says why (subscription_expired, licence_blocked
 *    with a reason, no_entitlement), but the contract is that a client that does not know a code
 *    treats it as a block, and a guest sees the same neutral notice either way, so the body is
 *    not inspected: a new code can never turn into a raw error screen;
 *  - module: 403 with NO code, only a message starting "Module '<key>' ..." (ModuleGuard).
 * shortcut: the 403 case matches on message text because the server gives no code; upgrade to
 * the code once cloud-api sends one and drop the message match.
 */
export function isServiceUnavailable(err: unknown): boolean {
  if (!axios.isAxiosError(err)) return false;
  const status = err.response?.status;
  if (status === 402) return true;
  const data = err.response?.data as { message?: unknown } | undefined;
  if (status === 403) {
    return typeof data?.message === 'string' && /^Module '[^']+'/.test(data.message);
  }
  return false;
}
