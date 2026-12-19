/**
 * Rules for what a demo tenant (tenants.is_demo) may send out, shared by cloud-api (decides at
 * dispatch) and cloud-worker (decides again per job) so the two cannot drift.
 *
 * A demo never causes a real push or webhook. E-mail is allowed to exactly one address, named by
 * the owner in DEMO_MAIL_ALLOWLIST. That address lives in the environment only.
 */

/** Plain ASCII address: no whitespace, no comma/semicolon/angle brackets, no display name. */
const PLAIN_ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export interface DemoMailAllowlist {
  /** Lower-cased canonical address, or null when e-mail from demos is off. */
  address: string | null;
  /** Set when a value was configured but is unusable (so the caller can log it at start). */
  problem?: string;
}

/**
 * Parses DEMO_MAIL_ALLOWLIST. Anything that is not one plain address (a list, a display name,
 * non-ASCII, internal whitespace) turns the exception OFF: a demo then sends no e-mail at all.
 * Surrounding whitespace in the env value is tolerated, nothing else.
 */
export function parseDemoMailAllowlist(raw: string | undefined | null): DemoMailAllowlist {
  const value = raw?.trim();
  if (!value) return { address: null };
  if (!PLAIN_ADDRESS.test(value)) {
    return {
      address: null,
      problem:
        'DEMO_MAIL_ALLOWLIST must be one plain ASCII address (no comma, semicolon, angle brackets or spaces); demo e-mail is disabled.',
    };
  }
  return { address: value.toLowerCase() };
}

/**
 * The address a demo e-mail may be sent to, or null when it must be blocked. The result is the
 * CANONICAL allowlist value, never the recipient's own string, so whatever odd bytes the
 * employee record holds (a Kelvin sign, a trailing line break) cannot reach the provider.
 * The recipient is not trimmed: a value that only matches after trimming is rejected.
 */
export function demoMailRecipient(to: string, allowlistAddress: string | null): string | null {
  if (!allowlistAddress || !PLAIN_ADDRESS.test(to)) return null;
  return to.toLowerCase() === allowlistAddress ? allowlistAddress : null;
}

/**
 * 'demo'    the tenant row says is_demo
 * 'unknown' the row is missing or the lookup failed: handled as blocked (fail closed)
 */
export type DemoBlockState = 'demo' | 'unknown';

export function demoBlockedReason(channel: string, state: DemoBlockState): string {
  return state === 'demo'
    ? `Demo tenant: ${channel} delivery is blocked and nothing was sent (e-mail is allowed to one owner-approved address only).`
    : `Tenant demo status could not be determined: ${channel} delivery is blocked and nothing was sent.`;
}
