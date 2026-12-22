import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import {
  addLicenceRefusedHandler,
  getLicenceLockLevel,
  setLicenceLockLevel,
} from '@/lib/licenceLock';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  SessionBootstrapError,
  setUnauthorizedHandler,
} from '@/utils/sessionAuth';

const session = {
  id: 'e1',
  firstName: null,
  lastName: null,
  email: null,
  tenantId: 't1',
  permissions: [],
  csrfToken: 'c',
};

beforeEach(() => {
  clearSessionMemory();
  acceptSession('c', session);
});
afterEach(() => {
  setLicenceLockLevel('none');
  setUnauthorizedHandler(null);
  clearSessionMemory();
  vi.unstubAllGlobals();
});

const stubFetch = (status: number, body: Record<string, unknown>) =>
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status, json: async () => body }));

describe('getBlob goes through the shared error path', () => {
  it.each([
    ['licence_blocked', 'suspended', 'full'],
    ['subscription_expired', 'expired', 'writes'],
    [undefined, undefined, 'full'],
  ] as const)(
    '402 %s locks (%s -> %s), refetches status, keeps code/reason',
    async (code, reason, level) => {
      const h = vi.fn();
      const off = addLicenceRefusedHandler(h);
      stubFetch(402, { code, reason });
      const err = await apiClient.getBlob('/reports/x.csv').then(
        () => {
          throw new Error('expected a rejection');
        },
        (e) => e as Error & { status?: number; code?: string; reason?: string }
      );
      expect(err).toMatchObject({ status: 402, code, reason });
      expect(getLicenceLockLevel()).toBe(level);
      expect(h).toHaveBeenCalledTimes(1);
      off();
    }
  );

  it('a 500 stays a plain failure and does not lock', async () => {
    stubFetch(500, {});
    await expect(apiClient.getBlob('/x')).rejects.toMatchObject({ status: 500 });
    expect(getLicenceLockLevel()).toBe('none');
  });
});

describe('a 402 on /auth/me', () => {
  it('is a session error with the subscription message, not a login redirect', async () => {
    clearSessionMemory();
    const unauthorized = vi.fn();
    setUnauthorizedHandler(unauthorized);
    stubFetch(402, { code: 'licence_blocked' });
    const err = await bootstrapSession().then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(SessionBootstrapError);
    expect(err.status).toBe(402);
    expect(unauthorized).not.toHaveBeenCalled();
  });
});
