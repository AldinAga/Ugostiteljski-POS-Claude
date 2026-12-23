import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { isLicenceLocked, setLicenceLocked } from '@/lib/licenceLock';
import { acceptSession, clearSessionMemory } from '@/utils/sessionAuth';

// A write first bootstraps the session; give it one so the 402 stub reaches the request itself.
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

const stub402 = (body: Record<string, unknown>) =>
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: false, status: 402, json: async () => body })
  );

const rejection = () =>
  apiClient.patch('/x', {}).then(
    () => {
      throw new Error('expected a rejection');
    },
    (e) => e as Error & { reason?: string }
  );

describe('402 licence_blocked', () => {
  it.each(['suspended', 'revoked', 'cancelled', 'unknown', 'brand_new_reason', undefined])(
    'reason %s locks, shows the block text (no "istekla") and keeps the reason',
    async (reason) => {
      stub402({ code: 'licence_blocked', reason });
      const err = await rejection();
      expect(isLicenceLocked()).toBe(true);
      expect(err).toMatchObject({ status: 402, code: 'licence_blocked', reason });
      const own: Record<string, string> = {
        suspended: 'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.',
        revoked: 'Licenca je opozvana. Rad je blokiran. Obratite se podršci.',
        cancelled: 'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.',
      };
      expect(err.message).toBe(
        (reason && Object.hasOwn(own, reason) ? own[reason] : undefined) ??
          'Licenca je blokirana. Obratite se podršci.'
      );
      expect(err.message).not.toMatch(/istekla/);
    }
  );

  it('subscription_expired keeps its own text and reason expired', async () => {
    stub402({ code: 'subscription_expired', reason: 'expired' });
    const err = await rejection();
    expect(isLicenceLocked()).toBe(true);
    expect(err.message).toMatch(/Licenca je istekla/);
    expect(err.reason).toBe('expired');
  });
});
