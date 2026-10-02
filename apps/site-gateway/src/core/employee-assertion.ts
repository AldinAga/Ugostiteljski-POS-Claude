/**
 * EMPLOYEE authorization for the Site Gateway's void routes.
 *
 * WHY THIS EXISTS
 * ---------------
 * core/device-auth.ts authenticates the TILL, not the person at it. Payment voids and item voids
 * used to stop there, taking the employee from a self-declared `employeeId` in the body, so a
 * waiter without `payments.void` could void a payment from the POS (the permission was enforced
 * only by pos-web hiding the button) and could write a manager's id into the audit trail while
 * doing it. Caching role permissions per employee here would not have fixed that: the employee id
 * would still be the caller's claim.
 *
 * MECHANISM
 * ---------
 * After a PIN login the till asks cloud-api (POST /auth/gateway-assertion, behind the normal
 * employee session) for a short statement: this employee, this tenant, these void permissions,
 * valid until T. cloud-api signs it with the entitlement Ed25519 key. The till sends it back to
 * the gateway as `X-Employee-Assertion`, and the gateway verifies it with the public key it
 * already holds for entitlement snapshots (`ENTITLEMENT_PUBLIC_KEY`). No cloud call is needed to
 * verify, so voids keep working with the WAN down for as long as the assertion is valid (12 h --
 * one shift). The employee written to the outbox is the ASSERTED one, never the body's.
 *
 * DOMAIN SEPARATION
 * -----------------
 * The key also signs entitlement snapshots. The signed message is
 * `pos.employee_assertion.v1\n` + canonical(payload), while an entitlement signs canonical(payload)
 * alone, so no signature is valid as both; `typ` is checked as well. The prefix is mirrored in
 * cloud-api's EmployeeAssertionService and pinned by literal in both test suites.
 *
 * Every refusal is a 403, never a 401: pos-web treats a gateway 401 as "this till is unpaired" and
 * wipes its device credential.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { canonicalize, verifyEd25519Signature } from '../components/entitlement-cache.js';
import type { Logger } from './logger.js';

export const EMPLOYEE_ASSERTION_HEADER = 'x-employee-assertion';
export const EMPLOYEE_ASSERTION_TYPE = 'pos.employee_assertion';
export const EMPLOYEE_ASSERTION_SIGNING_PREFIX = 'pos.employee_assertion.v1\n';

/** The permissions the gateway itself enforces; cloud-api puts only these into an assertion. */
export type GatewayPermission = 'payments.void' | 'orders.cancel_sent_item' | 'orders.add_item';

const PERMISSION_DENIED_MESSAGES: Record<GatewayPermission, string> = {
  'payments.void': 'Nemate dozvolu za storniranje uplate.',
  // Item void of a NOT-yet-sent line: whoever may add it may take it back.
  'orders.add_item': 'Nemate dozvolu za uklanjanje stavke.',
  // Item void of a line already sent to the kitchen.
  'orders.cancel_sent_item': 'Nemate dozvolu za storniranje stavke poslate u kuhinju.',
};

/** 403 for an authenticated employee who lacks `permission`. */
export function sendPermissionDenied(reply: FastifyReply, permission: GatewayPermission) {
  return reply.status(403).send({
    code: 'PERMISSION_DENIED',
    error: PERMISSION_DENIED_MESSAGES[permission],
  });
}

interface EmployeeAssertionPayload {
  typ: string;
  v: number;
  tenant_id: string;
  /** The employee's home location (cloud-side employees.location_id); null = any location. */
  location_id: string | null;
  employee_id: string;
  permissions: string[];
  issued_at: string;
  expires_at: string;
  nonce: string;
  key_id: string;
}

/**
 * How far ahead of the gateway's trusted clock a cloud-issued `issued_at` may be. Covers normal
 * skew between the two clocks; anything beyond it means this box's clock was set back, which would
 * otherwise keep expired assertions alive.
 */
export const MAX_ISSUED_AT_SKEW_MS = 5 * 60 * 1000;

export type EmployeeAssertionFailure =
  | 'MISSING'
  | 'MALFORMED'
  | 'NO_PUBLIC_KEY'
  | 'INVALID_SIGNATURE'
  | 'WRONG_TYPE'
  | 'TENANT_MISMATCH'
  | 'LOCATION_MISMATCH'
  | 'ISSUED_IN_FUTURE'
  | 'EXPIRED';

export type EmployeeAssertionResult =
  | {
      ok: true;
      employeeId: string;
      permissions: ReadonlySet<string>;
      /** The raw header value, carried in the outbox so the cloud can verify it too. */
      assertion: string;
    }
  | { ok: false; reason: EmployeeAssertionFailure };

export interface EmployeeAssertionVerifierOptions {
  /** ENTITLEMENT_PUBLIC_KEY. Unset means every assertion is refused (fail closed). */
  publicKey: string | undefined;
  /** Trusted clock -- EntitlementCacheService.getTrustedNow in production (rollback-resistant). */
  now: () => Date;
  logger: Logger;
  /**
   * Called with the cloud-signed issued_at of every verified assertion. Production raises the
   * entitlement cache's trusted-time floor with it (EntitlementCacheService.observeTrustedTime),
   * so rolling the OS clock back cannot revive an assertion that has expired by cloud time.
   */
  observeIssuedAt: (issuedAt: Date) => void;
}

export class EmployeeAssertionVerifier {
  private readonly publicKey: string;

  constructor(private readonly options: EmployeeAssertionVerifierOptions) {
    this.publicKey = (options.publicKey ?? '').trim();
    if (!this.publicKey) {
      options.logger.warn(
        'ENTITLEMENT_PUBLIC_KEY is not set: employee assertions cannot be verified, so every ' +
          'payment and item void on this gateway will be refused.'
      );
    }
  }

  /**
   * @param device the AUTHENTICATED device's tenant (the assertion must name the same one) and
   *   location (an assertion bound to a location is valid only on a device of that location).
   */
  verify(
    raw: string | undefined,
    device: { tenantId: string; locationId: string | undefined }
  ): EmployeeAssertionResult {
    if (!raw) return { ok: false, reason: 'MISSING' };
    if (!this.publicKey) return { ok: false, reason: 'NO_PUBLIC_KEY' };

    let payload: EmployeeAssertionPayload;
    let signature: string;
    try {
      const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      payload = decoded?.payload;
      signature = decoded?.signature;
      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof signature !== 'string' ||
        typeof payload.employee_id !== 'string' ||
        !payload.employee_id ||
        typeof payload.tenant_id !== 'string' ||
        typeof payload.issued_at !== 'string' ||
        typeof payload.expires_at !== 'string' ||
        !(payload.location_id === null || typeof payload.location_id === 'string') ||
        !Array.isArray(payload.permissions)
      ) {
        return { ok: false, reason: 'MALFORMED' };
      }
    } catch {
      return { ok: false, reason: 'MALFORMED' };
    }

    const message = EMPLOYEE_ASSERTION_SIGNING_PREFIX + canonicalize(payload);
    if (!verifyEd25519Signature(this.publicKey, message, signature)) {
      return { ok: false, reason: 'INVALID_SIGNATURE' };
    }
    if (payload.typ !== EMPLOYEE_ASSERTION_TYPE || payload.v !== 1) {
      return { ok: false, reason: 'WRONG_TYPE' };
    }
    if (payload.tenant_id !== device.tenantId) {
      return { ok: false, reason: 'TENANT_MISMATCH' };
    }
    // A location-bound assertion is a bearer token for that location only. A device configured
    // without a location cannot prove where it is, so it cannot accept a bound one either.
    if (payload.location_id !== null && payload.location_id !== device.locationId) {
      return { ok: false, reason: 'LOCATION_MISMATCH' };
    }
    const now = this.options.now().getTime();
    const issuedAt = new Date(payload.issued_at).getTime();
    if (Number.isNaN(issuedAt) || issuedAt > now + MAX_ISSUED_AT_SKEW_MS) {
      return { ok: false, reason: 'ISSUED_IN_FUTURE' };
    }
    const expiresAt = new Date(payload.expires_at).getTime();
    if (Number.isNaN(expiresAt) || expiresAt <= now) {
      return { ok: false, reason: 'EXPIRED' };
    }

    // Cloud-signed time: never lets the trusted clock go below it again.
    this.options.observeIssuedAt(new Date(issuedAt));
    return {
      ok: true,
      employeeId: payload.employee_id,
      permissions: new Set(payload.permissions.filter((p) => typeof p === 'string')),
      assertion: raw,
    };
  }
}

function readHeader(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves the employee a void is performed by, or refuses with 403 and returns null (callers
 * `if (!employeeId) return reply;`). The returned id is the one to record -- a body `employeeId`
 * that names someone else is refused, not overridden, like a mismatched body tenantId.
 */
export function requireEmployeePermission(
  request: FastifyRequest,
  reply: FastifyReply,
  verifier: EmployeeAssertionVerifier,
  permission: GatewayPermission,
  claimedEmployeeId?: string
): VerifiedEmployee | null {
  const employee = requireEmployee(request, reply, verifier, claimedEmployeeId);
  if (!employee) return null;
  if (!employee.permissions.has(permission)) {
    sendPermissionDenied(reply, permission);
    return null;
  }
  return employee;
}

export interface VerifiedEmployee {
  employeeId: string;
  permissions: ReadonlySet<string>;
  /** Raw assertion, written into the void's outbox event for the cloud to verify again. */
  assertion: string;
}

/**
 * The verified employee and their gateway permissions, or null after a 403. For routes whose
 * required permission depends on state only known inside the write (the item void: pending vs
 * sent), so the caller checks the permission there, not here.
 */
export function requireEmployee(
  request: FastifyRequest,
  reply: FastifyReply,
  verifier: EmployeeAssertionVerifier,
  claimedEmployeeId?: string
): VerifiedEmployee | null {
  const tenantId = request.tenantId;
  if (!tenantId) {
    // Unreachable past the device-auth hook; refuse rather than verify against no tenant.
    reply.status(403).send({ code: 'EMPLOYEE_REQUIRED', error: 'Prijava zaposlenog je obavezna.' });
    return null;
  }

  const result = verifier.verify(readHeader(request.headers[EMPLOYEE_ASSERTION_HEADER]), {
    tenantId,
    locationId: request.locationId,
  });
  if (!result.ok) {
    if (result.reason === 'MISSING') {
      reply.status(403).send({
        code: 'EMPLOYEE_REQUIRED',
        error: 'Prijava zaposlenog je obavezna. Prijavite se ponovo.',
      });
      return null;
    }
    // One wire answer for every other reason; the specific one goes to the log only.
    request.log?.warn?.({ reason: result.reason }, 'Rejected employee assertion');
    reply.status(403).send({
      code: 'EMPLOYEE_ASSERTION_INVALID',
      error: 'Prijava zaposlenog nije važeća ili je istekla. Prijavite se ponovo.',
    });
    return null;
  }

  if (claimedEmployeeId && claimedEmployeeId !== result.employeeId) {
    reply.status(403).send({
      code: 'EMPLOYEE_MISMATCH',
      error: 'Zaposleni u zahtevu nije prijavljeni zaposleni.',
    });
    return null;
  }

  return {
    employeeId: result.employeeId,
    permissions: result.permissions,
    assertion: result.assertion,
  };
}
