import { describe, expect, it, vi } from 'vitest';
import * as pairing from '@platform/onboarding/pairing/node';
import { DeviceAuthService } from './device-auth.js';
import type { Logger } from './logger.js';

vi.mock('@platform/onboarding/pairing/node', async (importOriginal) => {
  const real = await importOriginal<typeof import('@platform/onboarding/pairing/node')>();
  return { ...real, verifyCredential: vi.fn(real.verifyCredential) };
});

const logger = {
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

/** A database whose device lookup returns `row`; only what authenticate() touches. */
function dbReturning(row: unknown) {
  return { prepare: () => ({ get: () => row, run: () => ({ changes: 0 }) }) } as any;
}

const presented = 'a'.repeat(64);

/**
 * The digest work happens for every request, before the unknown/revoked/credential-less early
 * returns, so an id that does not exist cannot be told from a wrong credential by timing. The
 * wire answer stays the one uniform INVALID_CREDENTIAL.
 */
describe('DeviceAuthService.authenticate: one cost and one answer for every failure', () => {
  it.each([
    ['an unknown device', undefined, null],
    [
      'a revoked device',
      { id: 'd1', status: 'revoked', credential_hash: 'b'.repeat(64), tenant_id: 't1' },
      'b'.repeat(64),
    ],
    [
      'a device with no credential',
      { id: 'd1', status: 'active', credential_hash: null, tenant_id: 't1' },
      null,
    ],
  ])('%s still runs verifyCredential and gets INVALID_CREDENTIAL', (_label, row, storedHash) => {
    const verify = vi.mocked(pairing.verifyCredential);
    verify.mockClear();

    const result = new DeviceAuthService(dbReturning(row), logger).authenticate('d1', presented);

    expect(result).toEqual({ ok: false, reason: 'INVALID_CREDENTIAL' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(storedHash, presented);
  });
});
