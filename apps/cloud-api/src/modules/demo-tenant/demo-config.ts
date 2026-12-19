import { parseDemoMailAllowlist } from '@pos/contracts';

/** Used only when DEMO_TENANT_LIMIT is not set at all. */
export const DEFAULT_DEMO_TENANT_LIMIT = 25;
export const MAX_DEMO_TENANT_LIMIT = 500;
export const MIN_DEMO_ADMIN_TOKEN_LENGTH = 32;

export class DemoLimitConfigError extends Error {}

/**
 * Unset = the default. Anything else must be a whole number from 1 to 500: a typo ('abc', '',
 * '0', '-2', '1e9') is an error that stops the create, never a silent fall back to a number the
 * operator did not choose.
 */
export function demoTenantLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_DEMO_TENANT_LIMIT;
  const n = /^\d{1,4}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_DEMO_TENANT_LIMIT) {
    throw new DemoLimitConfigError(
      `DEMO_TENANT_LIMIT mora biti ceo broj od 1 do ${MAX_DEMO_TENANT_LIMIT}.`
    );
  }
  return n;
}

/** The token that opens internal/demo-tenants; shorter than 32 characters counts as not configured. */
export function usableDemoAdminToken(raw: string | undefined): string {
  return raw && raw.length >= MIN_DEMO_ADMIN_TOKEN_LENGTH ? raw : '';
}

export interface DemoConfigStatus {
  mail: {
    /** True when a demo may send e-mail to exactly one owner-approved address. */
    allowed: boolean;
    /** True when DEMO_MAIL_ALLOWLIST is set but unusable (so demo e-mail is off). */
    misconfigured: boolean;
  };
  /** Cloud side of A4: the gateway asks GET fiscal/storno-approval-threshold/provider-mode and gets mock for a demo. */
  fiscal: { blocked: true; reason: 'provider_mode_endpoint' };
  /** null when DEMO_TENANT_LIMIT is invalid (create is refused until it is fixed). */
  limit: { max: number | null };
}

/**
 * Deliberately no part of the address (not even a first letter or the domain): the answer ends
 * up in an admin browser session and the address is the owner's private one.
 */
export function demoConfigStatus(env: {
  DEMO_MAIL_ALLOWLIST?: string;
  DEMO_TENANT_LIMIT?: string;
}): DemoConfigStatus {
  const parsed = parseDemoMailAllowlist(env.DEMO_MAIL_ALLOWLIST);
  let max: number | null = null;
  try {
    max = demoTenantLimit(env.DEMO_TENANT_LIMIT);
  } catch {
    // reported as null
  }
  return {
    mail: { allowed: parsed.address !== null, misconfigured: parsed.problem !== undefined },
    fiscal: { blocked: true, reason: 'provider_mode_endpoint' },
    limit: { max },
  };
}
