import * as crypto from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { EmployeeAssertionService } from './employee-assertion.service';
import { Ed25519Service } from '../subscription/crypto/ed25519.service';

/**
 * The signed statement the Site Gateway checks before a payment or item void (security
 * hardening: the gateway used to authenticate only the device, so any employee at a paired till
 * could void). The gateway verifies it OFFLINE with the entitlement public key it already holds.
 *
 * The prefix and the canonical form are written out here, not imported: the gateway's verifier
 * (apps/site-gateway/src/core/employee-assertion.ts) and its test kit pin the same literal, so the
 * two sides agree through the spec rather than through a shared constant that could drift on
 * both ends at once.
 */
const SIGNING_PREFIX = 'pos.employee_assertion.v1\n';
const TENANT = '11111111-1111-4111-8111-111111111111';
const EMPLOYEE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';

function canonical(payload: Record<string, unknown>): string {
  const keys = Object.keys(payload).sort();
  return (
    '{' + keys.map((k) => JSON.stringify(k) + ':' + JSON.stringify(payload[k])).join(',') + '}'
  );
}

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey,
    privateKeyB64: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

function decode(assertion: string) {
  return JSON.parse(Buffer.from(assertion, 'base64url').toString('utf8')) as {
    payload: Record<string, any>;
    signature: string;
  };
}

describe('EmployeeAssertionService', () => {
  const keys = keyPair();
  let rbac: { getEffectivePermissions: jest.Mock };
  let config: { get: jest.Mock };
  let service: EmployeeAssertionService;

  beforeEach(() => {
    rbac = {
      getEffectivePermissions: jest
        .fn()
        .mockResolvedValue(['orders.create', 'payments.void', 'settings.manage']),
    };
    config = {
      get: jest.fn((key: string) =>
        key === 'entitlement.privateKey'
          ? keys.privateKeyB64
          : key === 'entitlement.keyId'
            ? 'key-1'
            : undefined
      ),
    };
    service = new EmployeeAssertionService(rbac as any, config as any, new Ed25519Service());
  });

  it('signs prefix + canonical payload with the entitlement key, so the gateway can verify offline', async () => {
    const { assertion } = await service.issue(TENANT, EMPLOYEE);
    const { payload, signature } = decode(assertion);

    const ok = crypto.verify(
      null,
      Buffer.from(SIGNING_PREFIX + canonical(payload), 'utf8'),
      keys.publicKey,
      Buffer.from(signature, 'base64')
    );
    expect(ok).toBe(true);
  });

  it('is not a valid signature over the bare payload (cannot pass as an entitlement-style signature)', async () => {
    const { payload, signature } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    const ok = crypto.verify(
      null,
      Buffer.from(canonical(payload), 'utf8'),
      keys.publicKey,
      Buffer.from(signature, 'base64')
    );
    expect(ok).toBe(false);
  });

  it('names the employee and tenant it was asked for, typed, and resolves THEIR permissions', async () => {
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);

    expect(rbac.getEffectivePermissions).toHaveBeenCalledWith(TENANT, EMPLOYEE);
    expect(payload).toMatchObject({
      typ: 'pos.employee_assertion',
      v: 1,
      tenant_id: TENANT,
      employee_id: EMPLOYEE,
      key_id: 'key-1',
    });
  });

  it('carries only the permissions the gateway enforces, not the whole RBAC set', async () => {
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    expect(payload.permissions).toEqual(['payments.void']);
  });

  it('carries orders.add_item too: it is what removing a not-yet-sent item needs', async () => {
    rbac.getEffectivePermissions.mockResolvedValue([
      'orders.create',
      'orders.add_item',
      'orders.cancel_sent_item',
      'payments.void',
    ]);
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    expect(payload.permissions).toEqual([
      'orders.add_item',
      'orders.cancel_sent_item',
      'payments.void',
    ]);
  });

  it('carries none when the employee holds neither void permission', async () => {
    rbac.getEffectivePermissions.mockResolvedValue(['orders.create']);
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    expect(payload.permissions).toEqual([]);
  });

  it('expires 12 hours after issue (one shift offline) and reports that expiry', async () => {
    const before = Date.now();
    const { assertion, expiresAt } = await service.issue(TENANT, EMPLOYEE);
    const { payload } = decode(assertion);

    const issued = new Date(payload.issued_at).getTime();
    const expires = new Date(payload.expires_at).getTime();
    expect(issued).toBeGreaterThanOrEqual(before - 1000);
    expect(expires - issued).toBe(12 * 60 * 60 * 1000);
    expect(expiresAt).toBe(payload.expires_at);
  });

  it('refuses honestly (503) when no signing key is configured, instead of issuing an unsigned one', async () => {
    config.get.mockReturnValue('');
    await expect(service.issue(TENANT, EMPLOYEE)).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });
});
