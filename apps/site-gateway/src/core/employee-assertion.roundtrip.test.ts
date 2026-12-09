import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { EmployeeAssertionVerifier } from './employee-assertion.js';

/**
 * Cloud -> gateway round trip (review M9). Each side pins the signing prefix by literal and has its
 * own canonicalize(); only an assertion actually ISSUED by cloud-api's EmployeeAssertionService and
 * VERIFIED by this gateway's verifier proves the two agree byte for byte.
 *
 * cloud-api's service is loaded by path at run time (not a static import) so this app's tsc
 * program, rooted at ./src, does not pull in another app's sources. Its collaborators are stand-
 * ins; the signing and payload code under test is the real one.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_SERVICE = path.resolve(
  here,
  '../../../cloud-api/src/modules/auth/employee-assertion.service.ts'
);
const CLOUD_ED25519 = path.resolve(here, '../../../cloud-api/src/common/crypto/ed25519.service.ts');

let EmployeeAssertionService: any;
let Ed25519Service: any;

// The first import of cloud-api's service transpiles it and its dependency graph; under a full
// parallel run that alone outlasts the 5 s per-test default and landed on the first test. Doing it
// once here keeps the tests' own timeout meaningful.
beforeAll(async () => {
  // A plain filesystem path: vite's loader does not decode a file URL's %20 (this repo's path
  // has a space in it).
  ({ EmployeeAssertionService } = await import(/* @vite-ignore */ CLOUD_SERVICE));
  ({ Ed25519Service } = await import(/* @vite-ignore */ CLOUD_ED25519));
}, 120_000);

async function cloudIssuer(locationId: string | null) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const config = {
    get: (key: string) =>
      key === 'employeeAssertion.privateKey'
        ? privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
        : key === 'employeeAssertion.keyId'
          ? 'roundtrip'
          : undefined,
  };
  const service = new EmployeeAssertionService(
    {
      getEffectivePermissions: async () => [
        'payments.void',
        'orders.add_item',
        'settings.manage',
        'other.key',
      ],
    },
    { findActiveInActiveTenant: async () => ({ locationId }) },
    config,
    new Ed25519Service()
  );
  return {
    service,
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

describe('cloud-issued assertion verified by the gateway', () => {
  it('verifies, with the employee and the permissions the cloud put in', async () => {
    const { service, publicKey } = await cloudIssuer(null);
    const { assertion } = await service.issue('tenant-rt', 'emp-rt');
    const verifier = new EmployeeAssertionVerifier({
      publicKey,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    });

    const result = verifier.verify(assertion, { tenantId: 'tenant-rt' });

    expect(result).toMatchObject({ ok: true, employeeId: 'emp-rt' });
    // settings.manage travels too: the gateway's local device approval reads it (api/routes.ts).
    expect(result.ok && [...result.permissions].sort()).toEqual([
      'orders.add_item',
      'payments.void',
      'settings.manage',
    ]);
  });

  it('carries no location claim, even for an employee with a home location (ruling N1)', async () => {
    const { service } = await cloudIssuer('loc-home');
    const { assertion } = await service.issue('tenant-rt', 'emp-rt');
    const { payload } = JSON.parse(Buffer.from(assertion, 'base64url').toString('utf8'));
    expect(payload).not.toHaveProperty('location_id');
  });

  // Task 6: the licence key no longer vouches for employees. An assertion signed with the cloud
  // assertion key must fail against the licence public key (the old ENTITLEMENT_PUBLIC_KEY).
  it('is refused when the gateway holds only a licence key', async () => {
    const { service } = await cloudIssuer(null);
    const licence = generateKeyPairSync('ed25519');
    const { assertion } = await service.issue('tenant-rt', 'emp-rt');
    const verifier = new EmployeeAssertionVerifier({
      publicKey: licence.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    });
    expect(verifier.verify(assertion, { tenantId: 'tenant-rt' })).toEqual({
      ok: false,
      reason: 'INVALID_SIGNATURE',
    });
  });

  it('names EMPLOYEE_ASSERTION_PUBLIC_KEY when no key is configured', () => {
    const warn = vi.fn();
    const verifier = new EmployeeAssertionVerifier({
      publicKey: undefined,
      now: () => new Date(),
      logger: { ...logger, warn } as any,
      observeIssuedAt: () => {},
    });
    expect(warn.mock.calls[0][0]).toMatch(/EMPLOYEE_ASSERTION_PUBLIC_KEY/);
    expect(verifier.verify('x', { tenantId: 't' })).toEqual({
      ok: false,
      reason: 'NO_PUBLIC_KEY',
    });
  });

  it('is refused for another tenant', async () => {
    const { service, publicKey } = await cloudIssuer(null);
    const { assertion } = await service.issue('tenant-rt', 'emp-rt');
    const verifier = new EmployeeAssertionVerifier({
      publicKey,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    });
    expect(verifier.verify(assertion, { tenantId: 'tenant-other' })).toEqual({
      ok: false,
      reason: 'TENANT_MISMATCH',
    });
  });
});
