import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';
import { RbacService } from './rbac.service';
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

@Injectable()
export class EmployeeAssertionService {
  constructor(
    private readonly rbac: RbacService,
    private readonly config: ConfigService,
    private readonly ed25519: Ed25519Service
  ) {}

  async issue(
    tenantId: string,
    employeeId: string
  ): Promise<{ assertion: string; expiresAt: string }> {
    const privateKey = this.config.get<string>('entitlement.privateKey');
    const keyId = this.config.get<string>('entitlement.keyId');
    if (!privateKey || !keyId) {
      // An unsigned assertion would be refused by every gateway anyway; say why instead.
      throw new ServiceUnavailableException(
        'Potpisni ključ nije podešen; storniranje na kasi trenutno nije moguće.'
      );
    }

    const effective = new Set(await this.rbac.getEffectivePermissions(tenantId, employeeId));
    const issuedAt = new Date();
    const payload = {
      typ: 'pos.employee_assertion',
      v: 1,
      tenant_id: tenantId,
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
}
