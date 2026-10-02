import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import { RbacService } from './rbac.service';
import { EmployeeService } from './employee.service';
import { Ed25519Service } from '../subscription/crypto/ed25519.service';

/**
 * Issues the signed "employee assertion" the Site Gateway requires before a payment or item void.
 *
 * The gateway authenticates the TILL (device credential); it had no way to know which employee was
 * at it, so a void needed only the device and `payments.void` was enforced by pos-web hiding a
 * button. The gateway must decide offline, so it cannot ask this API per request. Instead the till
 * fetches this statement after login and the gateway verifies it with the entitlement public key
 * it already holds (apps/site-gateway/src/core/employee-assertion.ts).
 *
 * Signed with the entitlement key under a domain prefix, so no assertion signature is ever valid
 * as an entitlement snapshot signature (those sign the canonical payload alone) or vice versa.
 */
export const EMPLOYEE_ASSERTION_SIGNING_PREFIX = 'pos.employee_assertion.v1\n';

/**
 * Only what the gateway enforces travels -- least privilege, and a small header. Item voids:
 * orders.add_item for a line not yet sent, orders.cancel_sent_item for one in the kitchen.
 */
export const GATEWAY_ENFORCED_PERMISSIONS = [
  'orders.add_item',
  'orders.cancel_sent_item',
  'payments.void',
] as const;

/** One shift: long enough to keep voiding through a WAN outage, short enough to bound a leak. */
export const EMPLOYEE_ASSERTION_TTL_MS = 12 * 60 * 60 * 1000;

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
  location_id: string | null;
  employee_id: string;
  permissions: string[];
  issued_at: string;
  expires_at: string;
  nonce: string;
  key_id: string;
}

export type AssertionVerification =
  { ok: true; permissions: ReadonlySet<string> } | { ok: false; reason: string };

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
    employeeId: string
  ): Promise<{ assertion: string; expiresAt: string }> {
    const { privateKey, keyId } = this.signingKey();

    const employee = await this.employees.findActiveInActiveTenant(tenantId, employeeId);
    if (!employee) {
      throw new ForbiddenException('Zaposleni ili firma nisu aktivni.');
    }

    const effective = new Set(await this.rbac.getEffectivePermissions(tenantId, employeeId));
    const issuedAt = new Date();
    const payload: AssertionPayload = {
      typ: 'pos.employee_assertion',
      v: 1,
      tenant_id: tenantId,
      // Binds the bearer statement to the employee's home location (cloud-side data, never the
      // caller's): the gateway refuses it on a device of another location. null = any location.
      location_id: employee.locationId ?? null,
      employee_id: employeeId,
      permissions: GATEWAY_ENFORCED_PERMISSIONS.filter((p) => effective.has(p)),
      issued_at: issuedAt.toISOString(),
      expires_at: new Date(issuedAt.getTime() + EMPLOYEE_ASSERTION_TTL_MS).toISOString(),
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
    expected: { tenantId: string; employeeId: string; locationId?: string | null; at: Date }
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
    if (
      payload.location_id !== null &&
      payload.location_id !== undefined &&
      expected.locationId &&
      payload.location_id !== expected.locationId
    ) {
      return { ok: false, reason: 'LOCATION_MISMATCH' };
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
    return { ok: true, permissions: new Set(payload.permissions) };
  }

  private signingKey(): { privateKey: string; keyId: string } {
    const privateKey = this.config.get<string>('entitlement.privateKey');
    const keyId = this.config.get<string>('entitlement.keyId');
    if (!privateKey || !keyId) {
      // An unsigned assertion would be refused by every gateway anyway; say why instead.
      throw new ServiceUnavailableException(
        'Potpisni ključ nije podešen; storniranje na kasi trenutno nije moguće.'
      );
    }
    return { privateKey, keyId };
  }
}
