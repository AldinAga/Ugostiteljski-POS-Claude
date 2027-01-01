import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import { RbacService } from './rbac.service';
import { EmployeeService } from './employee.service';
import { Ed25519Service } from '../../common/crypto/ed25519.service';

/**
 * Issues the signed "employee assertion" the Site Gateway requires before a payment or item void.
 *
 * The gateway authenticates the TILL (device credential); it had no way to know which employee was
 * at it, so a void needed only the device and `payments.void` was enforced by pos-web hiding a
 * button. The gateway must decide offline, so it cannot ask this API per request. Instead the till
 * fetches this statement after login and the gateway verifies it with the assertion public key it
 * received when it was paired (GET /devices/trust-keys; apps/site-gateway/src/core/employee-assertion.ts).
 *
 * Signed with a key of its own (EMPLOYEE_ASSERTION_PRIVATE_KEY), never the licence key, which is
 * retired separately. The domain prefix is kept as defence in depth: no assertion signature can
 * be valid as any other kind of signed document, whichever key it was made with.
 */
export const EMPLOYEE_ASSERTION_SIGNING_PREFIX = 'pos.employee_assertion.v1\n';

/**
 * Only what the gateway enforces travels -- least privilege, and a small header. Item voids:
 * orders.add_item for a line not yet sent, orders.cancel_sent_item for one in the kitchen.
 * settings.manage: approving a waiting till or kitchen screen on a till while the internet is
 * down (the gateway's POST /api/pairing/requests/:id/approve-local), a manager's act.
 * pos.payments.refund and pos.fiscal.copy: the gateway's fiscal refund and copy routes demand an
 * assertion holding them, so without them here no till could ever refund or reprint. Advance
 * issuing is not assertion-gated in the gateway, so pos.fiscal.advance stays out.
 */
export const GATEWAY_ENFORCED_PERMISSIONS = [
  'orders.add_item',
  'orders.cancel_sent_item',
  'payments.void',
  'settings.manage',
  'pos.payments.refund',
  'pos.fiscal.copy',
  'fiscal.training.manage',
] as const;

/**
 * Supervisor approval of one fiscal storno. A different prefix and `typ` from the employee
 * assertion (domain separation, pinned by literal in both suites) and the same key, so no new
 * secret reaches the gateway. Bound to one document and one requester and valid for two minutes:
 * it is never refreshed or cached by the till.
 */
export const APPROVAL_ASSERTION_SIGNING_PREFIX = 'pos.approval_assertion.v1\n';
export const APPROVAL_ASSERTION_TTL_MS = 2 * 60 * 1000;

/** One shift: long enough to keep voiding through a WAN outage, short enough to bound a leak. */
export const EMPLOYEE_ASSERTION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Under an expired or suspended licence the statement carries pos.payments.refund and nothing else
 * (a storno is all such a restaurant may still do, owner 2026-12-28), and lives half an hour: a
 * manager must not be able to approve a new till or void items on a 12-hour statement signed while
 * the licence was blocked.
 */
export const LAPSED_ASSERTION_PERMISSIONS = ['pos.payments.refund'] as const;
export const EMPLOYEE_ASSERTION_LAPSED_TTL_MS = 30 * 60 * 1000;

/** Key-sorted JSON, identical to the gateway's canonicalize() for this flat payload. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalize(v)).join(',') + ']';
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    '{' +
    keys
      .map((k) => JSON.stringify(k) + ':' + canonicalize((value as Record<string, unknown>)[k]))
      .join(',') +
    '}'
  );
}

/**
 * Allowed difference between the gateway's clock (an event's occurredAt) and the cloud's (the
 * assertion's issued_at / expires_at) when checking that a void happened inside the window.
 * Matches the gateway's MAX_ISSUED_AT_SKEW_MS.
 */
export const EMPLOYEE_ASSERTION_CLOCK_SKEW_MS = 5 * 60 * 1000;

interface AssertionPayload {
  typ: string;
  v: number;
  tenant_id: string;
  // No location claim (ruling N1): roles are tenant-wide and PIN login works at every location,
  // so an owner or manager must be able to void at any till of the tenant.
  employee_id: string;
  permissions: string[];
  issued_at: string;
  expires_at: string;
  nonce: string;
  key_id: string;
}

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
  key_id: string;
}

export interface ApprovalClaim {
  tenantId: string;
  approverId: string;
  requesterId: string;
  documentId: string;
}

export type AssertionVerification =
  { ok: true; permissions: ReadonlySet<string>; issuedAt: Date } | { ok: false; reason: string };

@Injectable()
export class EmployeeAssertionService {
  constructor(
    private readonly rbac: RbacService,
    private readonly employees: EmployeeService,
    private readonly config: ConfigService,
    private readonly ed25519: Ed25519Service
  ) {}

  /**
   * Whether the employee is active in an active tenant NOW. The JWT guard is stateless and never
   * reads employees.is_active, so without this a deactivated employee holding a still-valid
   * access token could mint a 12-hour assertion, and a synced void by a fired employee would apply.
   */
  findActiveEmployee(tenantId: string, employeeId: string) {
    return this.employees.findActiveInActiveTenant(tenantId, employeeId);
  }

  async issue(
    tenantId: string,
    employeeId: string,
    options: { lapsed?: boolean } = {}
  ): Promise<{ assertion: string; expiresAt: string }> {
    const { privateKey, keyId } = this.signingKey();

    if (!(await this.employees.findActiveInActiveTenant(tenantId, employeeId))) {
      throw new ForbiddenException('Zaposleni ili firma nisu aktivni.');
    }

    // Taken BEFORE the permissions are read: a role change landing in between is then stamped after
    // issuedAt, so the sync check refuses this assertion instead of trusting stale permissions.
    const issuedAt = new Date();
    const effective = new Set(await this.rbac.getEffectivePermissions(tenantId, employeeId));
    const payload: AssertionPayload = {
      typ: 'pos.employee_assertion',
      v: 1,
      tenant_id: tenantId,
      employee_id: employeeId,
      permissions: (options.lapsed
        ? LAPSED_ASSERTION_PERMISSIONS
        : GATEWAY_ENFORCED_PERMISSIONS
      ).filter((p) => effective.has(p)),
      issued_at: issuedAt.toISOString(),
      expires_at: new Date(
        issuedAt.getTime() +
          (options.lapsed ? EMPLOYEE_ASSERTION_LAPSED_TTL_MS : EMPLOYEE_ASSERTION_TTL_MS)
      ).toISOString(),
      nonce: crypto.randomUUID(),
      key_id: keyId,
    };
    const signature = this.ed25519.sign(
      privateKey,
      EMPLOYEE_ASSERTION_SIGNING_PREFIX + canonicalize(payload)
    );
    return {
      assertion: Buffer.from(JSON.stringify({ payload, signature }), 'utf8').toString('base64url'),
      expiresAt: payload.expires_at,
    };
  }

  /** The approver's PIN was checked by the caller; this only signs, for an active approver. */
  async issueApproval(claim: ApprovalClaim): Promise<{ approval: string; expiresAt: string }> {
    const { privateKey, keyId } = this.signingKey();
    if (!(await this.employees.findActiveInActiveTenant(claim.tenantId, claim.approverId))) {
      throw new ForbiddenException('Zaposleni ili firma nisu aktivni.');
    }
    const issuedAt = new Date();
    const payload: ApprovalPayload = {
      typ: 'pos.approval_assertion',
      v: 1,
      tenant_id: claim.tenantId,
      approver_id: claim.approverId,
      requester_id: claim.requesterId,
      action: 'fiscal.refund',
      document_id: claim.documentId,
      issued_at: issuedAt.toISOString(),
      expires_at: new Date(issuedAt.getTime() + APPROVAL_ASSERTION_TTL_MS).toISOString(),
      nonce: crypto.randomUUID(),
      key_id: keyId,
    };
    const signature = this.ed25519.sign(
      privateKey,
      APPROVAL_ASSERTION_SIGNING_PREFIX + canonicalize(payload)
    );
    return {
      approval: Buffer.from(JSON.stringify({ payload, signature }), 'utf8').toString('base64url'),
      expiresAt: payload.expires_at,
    };
  }

  /**
   * Checks an approval carried back in a fiscal event: signature, type, tenant, approver and
   * requester. The validity window is the gateway's check at storno time; a storno that is retried
   * for hours must not lose its approver here. The document binding is not re-checked either: the
   * event describes the storno document, the token names the ORIGINAL.
   */
  verifyApproval(
    raw: string,
    expected: Omit<ApprovalClaim, 'documentId'> & { documentId?: string }
  ): { ok: true } | { ok: false; reason: string } {
    const { privateKey } = this.signingKey();
    let payload: ApprovalPayload;
    let signature: string;
    try {
      const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      payload = decoded?.payload;
      signature = decoded?.signature;
      if (!payload || typeof payload !== 'object' || typeof signature !== 'string') {
        return { ok: false, reason: 'MALFORMED' };
      }
    } catch {
      return { ok: false, reason: 'MALFORMED' };
    }
    let valid = false;
    try {
      valid = crypto.verify(
        null,
        Buffer.from(APPROVAL_ASSERTION_SIGNING_PREFIX + canonicalize(payload), 'utf8'),
        crypto.createPublicKey(
          crypto.createPrivateKey({
            key: Buffer.from(privateKey, 'base64'),
            format: 'der',
            type: 'pkcs8',
          })
        ),
        Buffer.from(signature, 'base64')
      );
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, reason: 'INVALID_SIGNATURE' };
    if (
      payload.typ !== 'pos.approval_assertion' ||
      payload.v !== 1 ||
      payload.action !== 'fiscal.refund'
    ) {
      return { ok: false, reason: 'WRONG_TYPE' };
    }
    if (payload.tenant_id !== expected.tenantId) return { ok: false, reason: 'TENANT_MISMATCH' };
    if (payload.approver_id !== expected.approverId) {
      return { ok: false, reason: 'APPROVER_MISMATCH' };
    }
    if (payload.requester_id !== expected.requesterId) {
      return { ok: false, reason: 'REQUESTER_MISMATCH' };
    }
    if (expected.documentId !== undefined && payload.document_id !== expected.documentId) {
      return { ok: false, reason: 'DOCUMENT_MISMATCH' };
    }
    return { ok: true };
  }

  /**
   * Verifies an assertion that came back inside a gateway's void event (SyncService). Same checks
   * as the gateway's verifier, plus the ones only the cloud can make: the event's employee must be
   * the asserted one, and the void must have happened inside the assertion's validity window.
   * The public key is derived from the signing key, so there is nothing extra to configure.
   *
   * @throws ServiceUnavailableException when no signing key is configured: a cloud
   *   misconfiguration, so the event is retried rather than refused.
   */
  verify(
    raw: string,
    expected: { tenantId: string; employeeId: string; at: Date }
  ): AssertionVerification {
    const { privateKey } = this.signingKey();
    let payload: AssertionPayload;
    let signature: string;
    try {
      const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      payload = decoded?.payload;
      signature = decoded?.signature;
      if (!payload || typeof payload !== 'object' || typeof signature !== 'string') {
        return { ok: false, reason: 'MALFORMED' };
      }
    } catch {
      return { ok: false, reason: 'MALFORMED' };
    }

    const publicKey = crypto.createPublicKey(
      crypto.createPrivateKey({
        key: Buffer.from(privateKey, 'base64'),
        format: 'der',
        type: 'pkcs8',
      })
    );
    let valid = false;
    try {
      valid = crypto.verify(
        null,
        Buffer.from(EMPLOYEE_ASSERTION_SIGNING_PREFIX + canonicalize(payload), 'utf8'),
        publicKey,
        Buffer.from(signature, 'base64')
      );
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, reason: 'INVALID_SIGNATURE' };
    if (payload.typ !== 'pos.employee_assertion' || payload.v !== 1) {
      return { ok: false, reason: 'WRONG_TYPE' };
    }
    if (payload.tenant_id !== expected.tenantId) return { ok: false, reason: 'TENANT_MISMATCH' };
    if (payload.employee_id !== expected.employeeId) {
      return { ok: false, reason: 'EMPLOYEE_MISMATCH' };
    }
    const at = expected.at.getTime();
    const issued = new Date(payload.issued_at).getTime();
    const expires = new Date(payload.expires_at).getTime();
    if (
      Number.isNaN(at) ||
      Number.isNaN(issued) ||
      Number.isNaN(expires) ||
      at < issued - EMPLOYEE_ASSERTION_CLOCK_SKEW_MS ||
      at > expires + EMPLOYEE_ASSERTION_CLOCK_SKEW_MS
    ) {
      return { ok: false, reason: 'OUTSIDE_VALIDITY_WINDOW' };
    }
    if (!Array.isArray(payload.permissions)) return { ok: false, reason: 'MALFORMED' };
    return { ok: true, permissions: new Set(payload.permissions), issuedAt: new Date(issued) };
  }

  private signingKey(): { privateKey: string; keyId: string } {
    // Deliberately NOT entitlement.*: the licence key is retired separately, and silently
    // signing with it would keep a key alive that gateways are told to stop trusting.
    const privateKey = this.config.get<string>('employeeAssertion.privateKey');
    const keyId = this.config.get<string>('employeeAssertion.keyId');
    if (!privateKey || !keyId) {
      // An unsigned assertion would be refused by every gateway anyway; say why instead.
      throw new ServiceUnavailableException(
        'Potpisni ključ nije podešen; storniranje na kasi trenutno nije moguće.'
      );
    }
    return { privateKey, keyId };
  }
}
