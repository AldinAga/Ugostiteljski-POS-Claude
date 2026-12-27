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
 * valid until T. cloud-api signs it with its own employee-assertion Ed25519 key. The till sends
 * it back to the gateway as `X-Employee-Assertion`, and the gateway verifies it with the public
 * key it stored when it was paired (`EMPLOYEE_ASSERTION_PUBLIC_KEY`, from cloud-api
 * GET /devices/trust-keys). It is NOT the licence key, which is retired separately. No cloud call is needed to
 * verify, so voids keep working with the WAN down for as long as the assertion is valid (12 h --
 * one shift). The employee written to the outbox is the ASSERTED one, never the body's.
 *
 * DOMAIN SEPARATION
 * -----------------
 * The signed message is `pos.employee_assertion.v1\n` + canonical(payload), while other signed
 * documents sign canonical(payload) alone, so no signature is valid as both even if a key were
 * ever reused; `typ` is checked as well. The prefix is mirrored in
 * cloud-api's EmployeeAssertionService and pinned by literal in both test suites.
 *
 * Every refusal is a 403, never a 401: pos-web treats a gateway 401 as "this till is unpaired" and
 * wipes its device credential.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { canonicalize, verifyEd25519Signature } from './signed-json.js';
import type { Logger } from './logger.js';

export const EMPLOYEE_ASSERTION_HEADER = 'x-employee-assertion';
export const EMPLOYEE_ASSERTION_TYPE = 'pos.employee_assertion';
export const EMPLOYEE_ASSERTION_SIGNING_PREFIX = 'pos.employee_assertion.v1\n';

/**
 * SUPERVISOR APPROVAL of a fiscal storno: a second, short (2 min) cloud-signed token that the till
 * obtains after a supervisor typed a PIN into cloud-api (POST /auth/approval-assertion). The PIN
 * never reaches this gateway. Same key as the employee assertion, a different prefix and typ, so
 * no signature is valid as both. Bound to one document and one cashier, and single use here.
 */
export const APPROVAL_ASSERTION_HEADER = 'x-approval-assertion';
export const APPROVAL_ASSERTION_TYPE = 'pos.approval_assertion';
export const APPROVAL_ASSERTION_SIGNING_PREFIX = 'pos.approval_assertion.v1\n';

/** The permissions the gateway itself enforces; cloud-api puts only these into an assertion. */
export type GatewayPermission =
  | 'payments.void'
  | 'orders.cancel_sent_item'
  | 'orders.add_item'
  // Fiscal storno and fiscal Copy at the till (components/fiscal/fiscal-routes.ts).
  | 'pos.payments.refund'
  | 'pos.fiscal.copy'
  // Switching a location's fiscal test (training) mode: the owner only (fiscal/receipt-routes.ts).
  | 'fiscal.training.manage'
  // Approving a waiting device on a till while the internet is down (api/routes.ts).
  | 'settings.manage';

const PERMISSION_DENIED_MESSAGES: Record<GatewayPermission, string> = {
  'settings.manage': 'Odobriti može samo vlasnik ili menadžer.',
  'payments.void': 'Nemate dozvolu za storniranje uplate.',
  'pos.payments.refund': 'Nemate dozvolu za storno fiskalnog računa.',
  'pos.fiscal.copy': 'Nemate dozvolu za izdavanje kopije računa.',
  'fiscal.training.manage': 'Test režim može da uključi samo vlasnik.',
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
  // Deliberately no location: roles are tenant-wide and PIN login works at every location, so an
  // owner or manager must be able to void at any till of the tenant.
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
  | 'ISSUED_IN_FUTURE'
  | 'EXPIRED';

export type ApprovalFailure =
  EmployeeAssertionFailure | 'DOCUMENT_MISMATCH' | 'REQUESTER_MISMATCH' | 'REPLAYED';

export type ApprovalResult =
  | {
      ok: true;
      approverId: string;
      /** Raw token, kept on the document for the cloud to verify. */ assertion: string;
    }
  | { ok: false; reason: ApprovalFailure };

interface ApprovalPayload {
  typ: string;
  v: number;
  tenant_id: string;
  approver_id: string;
  requester_id: string;
  action: string;
  document_id: string;
  issued_at: string;
  expires_at: string;
  nonce: string;
}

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
  /** EMPLOYEE_ASSERTION_PUBLIC_KEY. Unset means every assertion is refused (fail closed). */
  publicKey: string | undefined;
  /** Trusted clock -- TrustedClock.getTrustedNow in production (rollback-resistant). */
  now: () => Date;
  logger: Logger;
  /**
   * Called with the cloud-signed issued_at of every verified assertion. Production raises the
   * gateway's trusted-time floor with it (TrustedClock.observeTrustedTime),
   * so rolling the OS clock back cannot revive an assertion that has expired by cloud time.
   */
  observeIssuedAt: (issuedAt: Date) => void;
}

export class EmployeeAssertionVerifier {
  private readonly publicKey: string;
  /** nonce -> expiry (ms) of approval tokens already used. In memory: a token lives two minutes. */
  private readonly usedApprovalNonces = new Map<string, number>();

  constructor(private readonly options: EmployeeAssertionVerifierOptions) {
    this.publicKey = (options.publicKey ?? '').trim();
    if (!this.publicKey) {
      options.logger.warn(
        'EMPLOYEE_ASSERTION_PUBLIC_KEY is not set: employee assertions cannot be verified, so every ' +
          'payment and item void on this gateway will be refused.'
      );
    }
  }

  /** For tests: how many used approval nonces are held. */
  approvalNonceCount(): number {
    return this.usedApprovalNonces.size;
  }

  /**
   * Verifies a storno approval and CLAIMS it: the nonce is recorded in the same synchronous step
   * as the checks that precede it, so two concurrent requests with one token cannot both pass.
   * A refused attempt records nothing. The approver MAY be the requester (owner decision).
   *
   * @param expected the AUTHENTICATED tenant, the document the storno is for (:id), and the
   *   employee asserted by X-Employee-Assertion.
   */
  verifyApproval(
    raw: string | undefined,
    expected: { tenantId: string; documentId: string; employeeId: string }
  ): ApprovalResult {
    if (!raw) return { ok: false, reason: 'MISSING' };
    if (!this.publicKey) return { ok: false, reason: 'NO_PUBLIC_KEY' };

    let payload: ApprovalPayload;
    let signature: string;
    try {
      const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      payload = decoded?.payload;
      signature = decoded?.signature;
      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof signature !== 'string' ||
        typeof payload.approver_id !== 'string' ||
        !payload.approver_id ||
        typeof payload.requester_id !== 'string' ||
        typeof payload.document_id !== 'string' ||
        typeof payload.tenant_id !== 'string' ||
        typeof payload.nonce !== 'string' ||
        !payload.nonce ||
        typeof payload.issued_at !== 'string' ||
        typeof payload.expires_at !== 'string'
      ) {
        return { ok: false, reason: 'MALFORMED' };
      }
    } catch {
      return { ok: false, reason: 'MALFORMED' };
    }

    const message = APPROVAL_ASSERTION_SIGNING_PREFIX + canonicalize(payload);
    if (!verifyEd25519Signature(this.publicKey, message, signature)) {
      return { ok: false, reason: 'INVALID_SIGNATURE' };
    }
    if (
      payload.typ !== APPROVAL_ASSERTION_TYPE ||
      payload.v !== 1 ||
      payload.action !== 'fiscal.refund'
    ) {
      return { ok: false, reason: 'WRONG_TYPE' };
    }
    if (payload.tenant_id !== expected.tenantId) return { ok: false, reason: 'TENANT_MISMATCH' };
    if (payload.document_id !== expected.documentId) {
      return { ok: false, reason: 'DOCUMENT_MISMATCH' };
    }
    if (payload.requester_id !== expected.employeeId) {
      return { ok: false, reason: 'REQUESTER_MISMATCH' };
    }
    const now = this.options.now().getTime();
    const issuedAt = new Date(payload.issued_at).getTime();
    if (Number.isNaN(issuedAt) || issuedAt > now + MAX_ISSUED_AT_SKEW_MS) {
      return { ok: false, reason: 'ISSUED_IN_FUTURE' };
    }
    const expiresAt = new Date(payload.expires_at).getTime();
    if (Number.isNaN(expiresAt) || expiresAt <= now) return { ok: false, reason: 'EXPIRED' };

    for (const [nonce, until] of this.usedApprovalNonces) {
      if (until <= now) this.usedApprovalNonces.delete(nonce);
    }
    if (this.usedApprovalNonces.has(payload.nonce)) return { ok: false, reason: 'REPLAYED' };
    this.usedApprovalNonces.set(payload.nonce, expiresAt);

    this.options.observeIssuedAt(new Date(issuedAt));
    return { ok: true, approverId: payload.approver_id, assertion: raw };
  }

  /** @param device the AUTHENTICATED device's tenant -- the assertion must name the same one. */
  verify(raw: string | undefined, device: { tenantId: string }): EmployeeAssertionResult {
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

/**
 * The supervisor who approved this storno, or null after a 403 (callers `if (!approver) return reply`).
 * Call only when the policy demands one and the cashier is already verified. The wire answer
 * does not say WHY a token failed (the reason goes to the log), and nothing is claimed on failure.
 */
export function requireStornoApproval(
  request: FastifyRequest,
  reply: FastifyReply,
  verifier: EmployeeAssertionVerifier,
  documentId: string,
  employeeId: string,
  subject = 'ovaj storno'
): { approverId: string; assertion: string } | null {
  const raw = readHeader(request.headers[APPROVAL_ASSERTION_HEADER]);
  const result = verifier.verifyApproval(raw, {
    tenantId: request.tenantId ?? '',
    documentId,
    employeeId,
  });
  if (result.ok) return { approverId: result.approverId, assertion: result.assertion };
  if (result.reason === 'MISSING') {
    reply.status(403).send({
      code: 'APPROVAL_REQUIRED',
      error: `Za ${subject} je potrebno odobrenje supervizora.`,
    });
    return null;
  }
  request.log?.warn?.({ reason: result.reason }, 'Rejected storno approval');
  reply.status(403).send({
    code: 'APPROVAL_INVALID',
    error: 'Odobrenje supervizora nije važeće ili je isteklo. Zatražite ga ponovo.',
  });
  return null;
}
