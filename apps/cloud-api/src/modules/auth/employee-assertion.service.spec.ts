import * as crypto from 'node:crypto';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { EmployeeAssertionService } from './employee-assertion.service';
import { Ed25519Service } from '../../common/crypto/ed25519.service';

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
  let employees: { findActiveInActiveTenant: jest.Mock };
  let service: EmployeeAssertionService;

  beforeEach(() => {
    rbac = {
      getEffectivePermissions: jest
        .fn()
        .mockResolvedValue(['orders.create', 'payments.void', 'settings.manage']),
    };
    config = {
      get: jest.fn((key: string) =>
        key === 'employeeAssertion.privateKey'
          ? keys.privateKeyB64
          : key === 'employeeAssertion.keyId'
            ? 'key-1'
            : undefined
      ),
    };
    employees = {
      findActiveInActiveTenant: jest.fn().mockResolvedValue({ locationId: null }),
    };
    service = new EmployeeAssertionService(
      rbac as any,
      employees as any,
      config as any,
      new Ed25519Service()
    );
  });

  // Review I1: the JWT guard is stateless, so issue() itself checks the employee is still active
  // in an active tenant -- otherwise a deactivated employee's live token mints a 12-hour assertion.
  describe('under an expired or suspended licence (lapsed)', () => {
    it('signs only pos.payments.refund, never settings.manage or a void, and lives 30 minutes', async () => {
      rbac.getEffectivePermissions.mockResolvedValue([
        'pos.payments.refund',
        'settings.manage',
        'payments.void',
        'orders.cancel_sent_item',
        'fiscal.training.manage',
      ]);
      const { assertion } = await service.issue(TENANT, EMPLOYEE, { lapsed: true });
      const { payload } = decode(assertion);
      expect(payload.permissions).toEqual(['pos.payments.refund']);
      const life = Date.parse(payload.expires_at) - Date.parse(payload.issued_at);
      expect(life).toBe(30 * 60 * 1000);
    });

    it('an employee without the refund permission gets an empty statement', async () => {
      rbac.getEffectivePermissions.mockResolvedValue(['settings.manage', 'payments.void']);
      const { assertion } = await service.issue(TENANT, EMPLOYEE, { lapsed: true });
      expect(decode(assertion).payload.permissions).toEqual([]);
    });

    it('a valid licence still gets the full 12-hour statement', async () => {
      rbac.getEffectivePermissions.mockResolvedValue([
        'pos.payments.refund',
        'settings.manage',
        'payments.void',
        'fiscal.training.manage',
      ]);
      const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
      expect(payload.permissions).toEqual([
        'payments.void',
        'settings.manage',
        'pos.payments.refund',
        'fiscal.training.manage',
      ]);
      expect(Date.parse(payload.expires_at) - Date.parse(payload.issued_at)).toBe(12 * 3600 * 1000);
    });
  });

  it('refuses to issue for an employee who is inactive or whose tenant is not active', async () => {
    employees.findActiveInActiveTenant.mockResolvedValue(null);
    await expect(service.issue(TENANT, EMPLOYEE)).rejects.toBeInstanceOf(ForbiddenException);
    expect(employees.findActiveInActiveTenant).toHaveBeenCalledWith(TENANT, EMPLOYEE);
  });

  // Ruling N1: roles are tenant-wide, so the assertion is not bound to a location.
  it('carries no location claim, even for an employee with a home location', async () => {
    employees.findActiveInActiveTenant.mockResolvedValue({ locationId: 'loc-home' });
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    expect(payload).not.toHaveProperty('location_id');
  });

  describe('verify (the assertion carried back in a void event)', () => {
    const expected = (
      overrides: Partial<{ employeeId: string; at: Date; tenantId: string }> = {}
    ) => ({
      tenantId: TENANT,
      employeeId: EMPLOYEE,
      at: new Date(),
      ...overrides,
    });

    it('accepts its own assertion and returns the asserted permissions', async () => {
      const { assertion } = await service.issue(TENANT, EMPLOYEE);
      const result = service.verify(assertion, expected());
      expect(result).toEqual({
        ok: true,
        permissions: new Set(['payments.void', 'settings.manage']),
        issuedAt: expect.any(Date),
      });
    });

    it.each([
      [
        'another employee',
        { employeeId: 'eeeeeeee-eeee-4eee-8eee-000000000000' },
        'EMPLOYEE_MISMATCH',
      ],
      ['another tenant', { tenantId: 'other-tenant' }, 'TENANT_MISMATCH'],
      [
        'a void after expiry',
        { at: new Date(Date.now() + 13 * 3600_000) },
        'OUTSIDE_VALIDITY_WINDOW',
      ],
      ['a void before issue', { at: new Date(Date.now() - 3600_000) }, 'OUTSIDE_VALIDITY_WINDOW'],
    ])('refuses %s', async (_label, overrides, reason) => {
      const { assertion } = await service.issue(TENANT, EMPLOYEE);
      expect(service.verify(assertion, expected(overrides))).toEqual({ ok: false, reason });
    });

    it.each([
      ['an unknown typ', { typ: 'pos.something_else' }],
      ['an unknown version', { v: 2 }],
    ])('refuses a validly signed assertion with %s (WRONG_TYPE)', async (_label, override) => {
      const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
      const altered = { ...payload, ...override };
      const signature = crypto
        .sign(
          null,
          Buffer.from(SIGNING_PREFIX + canonical(altered), 'utf8'),
          crypto.createPrivateKey({
            key: Buffer.from(keys.privateKeyB64, 'base64'),
            format: 'der',
            type: 'pkcs8',
          })
        )
        .toString('base64');
      const resigned = Buffer.from(JSON.stringify({ payload: altered, signature })).toString(
        'base64url'
      );
      expect(service.verify(resigned, expected())).toEqual({ ok: false, reason: 'WRONG_TYPE' });
    });

    it('refuses a payload changed after signing', async () => {
      const decoded = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
      decoded.payload.permissions = ['payments.void', 'orders.cancel_sent_item'];
      const tampered = Buffer.from(JSON.stringify(decoded)).toString('base64url');
      expect(service.verify(tampered, expected())).toEqual({
        ok: false,
        reason: 'INVALID_SIGNATURE',
      });
    });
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
    expect(payload.permissions).toEqual(['payments.void', 'settings.manage']);
    expect(payload.permissions).not.toContain('orders.create');
  });

  // The gateway lets only a manager approve a waiting device on a till while the internet is
  // down (site-gateway POST /api/pairing/requests/:id/approve-local), and settings.manage is how
  // it knows one is logged in.
  it('carries settings.manage: approving a waiting device on a till offline needs it', async () => {
    rbac.getEffectivePermissions.mockResolvedValue(['orders.create', 'settings.manage']);
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    expect(payload.permissions).toEqual(['settings.manage']);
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

  it('carries the fiscal refund and copy keys, but never advance (the gateway does not gate it)', async () => {
    rbac.getEffectivePermissions.mockResolvedValue([
      'pos.payments.refund',
      'pos.fiscal.copy',
      'pos.fiscal.advance',
    ]);
    const { payload } = decode((await service.issue(TENANT, EMPLOYEE)).assertion);
    expect(payload.permissions).toEqual(['pos.payments.refund', 'pos.fiscal.copy']);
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

  // Task 6: the licence key is being deleted, so assertions must not depend on it. With only the
  // old entitlement.* settings present the service must refuse rather than quietly sign with them.
  it('never falls back to the licence (entitlement) key when the assertion key is unset', async () => {
    config.get.mockImplementation((key: string) =>
      key === 'entitlement.privateKey'
        ? keys.privateKeyB64
        : key === 'entitlement.keyId'
          ? 'licence-key'
          : undefined
    );
    await expect(service.issue(TENANT, EMPLOYEE)).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
    expect(() =>
      service.verify('x', { tenantId: TENANT, employeeId: EMPLOYEE, at: new Date() })
    ).toThrow(ServiceUnavailableException);
  });

  it('does not verify an assertion signed by a different (licence) key', async () => {
    const licence = keyPair();
    const { assertion } = await service.issue(TENANT, EMPLOYEE);
    const { payload } = decode(assertion);
    const signature = crypto
      .sign(
        null,
        Buffer.from(SIGNING_PREFIX + canonical(payload), 'utf8'),
        crypto.createPrivateKey({
          key: Buffer.from(licence.privateKeyB64, 'base64'),
          format: 'der',
          type: 'pkcs8',
        })
      )
      .toString('base64');
    const forged = Buffer.from(JSON.stringify({ payload, signature })).toString('base64url');
    expect(
      service.verify(forged, { tenantId: TENANT, employeeId: EMPLOYEE, at: new Date() })
    ).toEqual({ ok: false, reason: 'INVALID_SIGNATURE' });
  });
});
