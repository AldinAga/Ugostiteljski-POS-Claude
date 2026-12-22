import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/api/client';
import {
  getLicenceLockLevel,
  isLicenceReadBlocked,
  lockLevelForCode,
  setLicenceLockLevel,
} from '../licenceLock';
import { acceptSession, clearSessionMemory } from '@/utils/sessionAuth';

afterEach(() => {
  setLicenceLockLevel('none');
  vi.unstubAllGlobals();
});

const session = () => {
  clearSessionMemory();
  acceptSession('c', {
    id: 'e',
    firstName: null,
    lastName: null,
    email: null,
    tenantId: 't',
    permissions: [],
    csrfToken: 'c',
  });
};
const stub402 = (code?: string) =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: false, status: 402, json: async () => ({ code }) })
  );

describe('lock level from a 402 code', () => {
  it.each([
    ['subscription_expired', 'writes'],
    ['no_entitlement', 'writes'],
    ['licence_blocked', 'full'],
    ['something_new', 'full'],
    [undefined, 'full'],
  ] as const)('%s -> %s', (code, level) => {
    expect(lockLevelForCode(code)).toBe(level);
  });

  it.each([
    ['subscription_expired', 'writes', false],
    ['no_entitlement', 'writes', false],
    ['licence_blocked', 'full', true],
    ['something_new', 'full', true],
  ] as const)('a real 402 %s sets %s (read blocked: %s)', async (code, level, readBlocked) => {
    session();
    stub402(code);
    await apiClient.patch('/x', {}).catch(() => undefined);
    expect(getLicenceLockLevel()).toBe(level);
    expect(isLicenceReadBlocked()).toBe(readBlocked);
  });

  it('a later expiry 402 never relaxes a full block', async () => {
    session();
    setLicenceLockLevel('full');
    stub402('subscription_expired');
    // A read, because a write would be refused locally before it reaches the server.
    await apiClient.get('/x').catch(() => undefined);
    expect(getLicenceLockLevel()).toBe('full');
  });

  it('a local refusal under a full block carries licence_blocked and the block text', async () => {
    session();
    setLicenceLockLevel('full');
    await expect(apiClient.patch('/x', {})).rejects.toMatchObject({
      code: 'licence_blocked',
      message: 'Licenca je blokirana. Obratite se podršci.',
    });
  });
});
