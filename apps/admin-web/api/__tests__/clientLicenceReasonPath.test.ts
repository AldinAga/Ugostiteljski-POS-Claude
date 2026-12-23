import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { getLicenceLockInfo, setLicenceLocked } from '@/lib/licenceLock';
import { acceptSession, clearSessionMemory } from '@/utils/sessionAuth';

// The whole path: real apiClient -> 402 body -> lock store -> the refusal of the NEXT write before
// any request. Each reason must come back as its own exact sentence.
const SUSPENDED = 'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.';
const REVOKED = 'Licenca je opozvana. Rad je blokiran. Obratite se podršci.';
const CANCELLED = 'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.';
const GENERIC = 'Licenca je blokirana. Obratite se podršci.';
const NO_LICENCE =
  'Nema aktivne licence. Za aktivaciju ili ponovno aktiviranje se obratite podršci.';

beforeEach(() => {
  clearSessionMemory();
  acceptSession('csrf-1', {
    id: 'e1',
    firstName: null,
    lastName: null,
    email: null,
    tenantId: 't1',
    permissions: [],
    csrfToken: 'csrf-1',
  });
});
afterEach(() => {
  setLicenceLocked(false);
  vi.unstubAllGlobals();
});

const stub402 = (body: Record<string, unknown>) => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 402, json: async () => body });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const message = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: Error) => e.message
  );

describe('402 -> lock store -> pre-flight text', () => {
  it.each([
    [{ code: 'licence_blocked', reason: 'suspended' }, SUSPENDED],
    [{ code: 'licence_blocked', reason: 'revoked' }, REVOKED],
    [{ code: 'licence_blocked', reason: 'cancelled' }, CANCELLED],
    [{ code: 'licence_blocked', reason: 'unknown' }, GENERIC],
    [{ code: 'no_entitlement' }, NO_LICENCE],
    [{ code: 'subscription_expired', reason: 'expired' }, /^Licenca je istekla\./],
  ])('%j', async (body, expected) => {
    const fetchMock = stub402(body);
    await message(apiClient.patch('/settings', {})); // the server refuses this write
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await message(apiClient.patch('/settings', {}));
    expect(fetchMock, 'second write must be refused before the network').toHaveBeenCalledTimes(1);
    if (typeof expected === 'string') expect(second).toBe(expected);
    else expect(second).toMatch(expected);
  });

  it('a later no_entitlement 402 (no reason) replaces an old cancelled reason', async () => {
    stub402({ code: 'licence_blocked', reason: 'cancelled' });
    await message(apiClient.patch('/settings', {}));
    expect(await message(apiClient.patch('/settings', {}))).toBe(CANCELLED);

    // Reads still go to the server under a full block; this one answers no_entitlement.
    stub402({ code: 'no_entitlement' });
    await message(apiClient.get('/orders'));
    expect(getLicenceLockInfo()).toEqual({ code: 'no_entitlement', reason: undefined });
    expect(await message(apiClient.patch('/settings', {}))).toBe(NO_LICENCE);
  });

  it('a later licence_blocked 402 without a reason keeps the cancelled sentence', async () => {
    stub402({ code: 'licence_blocked', reason: 'cancelled' });
    await message(apiClient.patch('/settings', {}));
    stub402({ code: 'licence_blocked' }); // same code, no reason: nothing new to say
    await message(apiClient.get('/orders'));
    expect(getLicenceLockInfo()).toEqual({ code: 'licence_blocked', reason: 'cancelled' });
    expect(await message(apiClient.patch('/settings', {}))).toBe(CANCELLED);
  });

  it('a later 402 without a code keeps what was known', async () => {
    stub402({ code: 'licence_blocked', reason: 'suspended' });
    await message(apiClient.patch('/settings', {}));
    stub402({ message: 'boom' });
    await message(apiClient.get('/orders'));
    expect(await message(apiClient.patch('/settings', {}))).toBe(SUSPENDED);
  });
});
