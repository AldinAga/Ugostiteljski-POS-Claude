import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
const CLOUD_ED25519 = path.resolve(
  here,
  '../../../cloud-api/src/modules/subscription/crypto/ed25519.service.ts'
);

async function cloudIssuer(locationId: string | null) {
  // A plain filesystem path: vite's loader does not decode a file URL's %20 (this repo's path
  // has a space in it).
  const { EmployeeAssertionService } = await import(/* @vite-ignore */ CLOUD_SERVICE);
  const { Ed25519Service } = await import(/* @vite-ignore */ CLOUD_ED25519);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const config = {
    get: (key: string) =>
      key === 'entitlement.privateKey'
        ? privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
        : key === 'entitlement.keyId'
          ? 'roundtrip'
          : undefined,
  };
  const service = new EmployeeAssertionService(
    { getEffectivePermissions: async () => ['payments.void', 'orders.add_item', 'other.key'] },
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
    expect(result.ok && [...result.permissions].sort()).toEqual([
      'orders.add_item',
      'payments.void',
    ]);
  });

  it('carries no location claim, even for an employee with a home location (ruling N1)', async () => {
    const { service } = await cloudIssuer('loc-home');
    const { assertion } = await service.issue('tenant-rt', 'emp-rt');
    const { payload } = JSON.parse(Buffer.from(assertion, 'base64url').toString('utf8'));
    expect(payload).not.toHaveProperty('location_id');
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
