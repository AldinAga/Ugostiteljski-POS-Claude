import { parseDemoMailAllowlist } from '@pos/contracts';

/** Default cap on demo tenants; DEMO_TENANT_LIMIT overrides it (a positive whole number). */
export const DEFAULT_DEMO_TENANT_LIMIT = 25;

export function demoTenantLimit(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_DEMO_TENANT_LIMIT;
}

/**
 * a***@d***.tld: first character of the local part, first character of the domain and the last
 * label (the TLD) are all that is shown. Never the whole address: the allowlist is the owner's
 * private address and this route's answer ends up in a browser. Anything that does not look like
 * an address is masked to a bare '***' rather than guessed at.
 */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1) return '***';
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  if (!domain || dot < 1) return '***';
  return `${local[0]}***@${domain[0]}***.${domain.slice(dot + 1)}`;
}

export interface DemoConfigStatus {
  mail: {
    /** True when a demo may send e-mail to exactly one owner-approved address. */
    allowed: boolean;
    /** Masked allowlist address, or null when none is usable. */
    address: string | null;
    /** True when DEMO_MAIL_ALLOWLIST is set but unusable (so demo e-mail is off). */
    misconfigured: boolean;
  };
  /**
   * Fiscal blocking for demos arrives with A4. Until then nothing is blocked here and the field
   * says so, so nobody reads `blocked: false` as a verified safety property.
   */
  fiscal: { blocked: false; reason: 'not_implemented' };
  limit: { max: number };
}

export function demoConfigStatus(env: {
  DEMO_MAIL_ALLOWLIST?: string;
  DEMO_TENANT_LIMIT?: string;
}): DemoConfigStatus {
  const parsed = parseDemoMailAllowlist(env.DEMO_MAIL_ALLOWLIST);
  return {
    mail: {
      allowed: parsed.address !== null,
      address: parsed.address ? maskEmail(parsed.address) : null,
      misconfigured: parsed.problem !== undefined,
    },
    fiscal: { blocked: false, reason: 'not_implemented' },
    limit: { max: demoTenantLimit(env.DEMO_TENANT_LIMIT) },
  };
}
