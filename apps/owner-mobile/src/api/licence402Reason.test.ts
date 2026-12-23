import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLicenceLock,
  getLicenceReason,
  licenceLockMessage,
  setLicenceLock,
} from '../licence/licenceLock';
import { REASON_TEXTS, type LicenceReason } from '../licence/reasonTexts';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));

// The body the server really sends (apps/cloud-api licence.guard.ts): flat, with the envelope fields.
const serverBody = (code: string, reason?: string) => ({
  statusCode: 402,
  message: 'Licenca nije aktivna.',
  error: 'Payment Required',
  code,
  ...(reason === undefined ? {} : { reason }),
  correlationId: 'c0ffee00-0000-4000-8000-000000000402',
  timestamp: '2026-12-23T10:00:00.000Z',
  path: '/api/v1/analytics/summary',
});
const err402 = (code: string, reason?: string) => ({
  isAxiosError: true,
  response: { status: 402, data: serverBody(code, reason) },
});

const FULL_LOCK_NO_CAUSE = {
  title: 'Pristup je zaključan',
  body: expect.stringContaining('Licenca ovog objekta trenutno ne važi'),
};

// code, reason on the wire, lock we must end in, reason the banner state must carry
const cases: Array<[string, string | undefined, string, LicenceReason]> = [
  ['licence_blocked', 'suspended', 'licence_blocked', 'suspended'],
  ['licence_blocked', 'revoked', 'licence_blocked', 'revoked'],
  ['licence_blocked', 'cancelled', 'licence_blocked', 'cancelled'],
  ['licence_blocked', 'unknown', 'licence_blocked', 'unknown'],
  ['subscription_expired', 'expired', 'subscription_expired', 'expired'],
  ['no_entitlement', undefined, 'no_entitlement', 'unknown'],
];

describe('a 402 body reason reaches the lock state and the banner', { timeout: 30000 }, () => {
  beforeEach(() => setLicenceLock(null));

  it.each(cases)('%s + %s', async (code, reason, lock, expectedReason) => {
    const { handleResponseError } = await import('./client');
    const out = vi.fn();
    handleResponseError(err402(code, reason), out);

    expect(getLicenceLock()).toBe(lock);
    expect(getLicenceReason()).toBe(expectedReason);
    expect(out).not.toHaveBeenCalled();

    // Same call the banner makes: code from useLicenceLock, reason from getLicenceReason.
    const msg = licenceLockMessage(getLicenceLock()!, getLicenceReason());
    if (['suspended', 'revoked', 'cancelled', 'expired'].includes(expectedReason)) {
      expect(msg).toEqual(REASON_TEXTS[expectedReason]);
    } else {
      expect(msg).toEqual(
        code === 'no_entitlement'
          ? expect.objectContaining({ title: 'Licenca nije aktivna' })
          : FULL_LOCK_NO_CAUSE
      );
    }
  });

  it('suspended, revoked and cancelled give three different banner titles', async () => {
    const { handleResponseError } = await import('./client');
    const titles = new Set<string>();
    for (const reason of ['suspended', 'revoked', 'cancelled']) {
      setLicenceLock(null);
      handleResponseError(err402('licence_blocked', reason), null);
      titles.add(licenceLockMessage(getLicenceLock()!, getLicenceReason()).title);
    }
    expect(titles.size).toBe(3);
  });
});
