import { describe, expect, it, vi } from 'vitest';
import {
  PushDeps,
  pushStatusLabel,
  registerPush,
  registerPushIfEnabled,
  unregisterPush,
} from './pushRegistration';

function deps(over: Partial<PushDeps> = {}): PushDeps & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    isDevice: true,
    platform: 'android',
    projectId: 'proj-1',
    getPermission: vi.fn(async () => 'granted' as const),
    requestPermission: vi.fn(async () => 'granted' as const),
    getExpoToken: vi.fn(async () => 'ExponentPushToken[abc]'),
    postToken: vi.fn(async () => ({ id: 'tok-1' })),
    deleteToken: vi.fn(async () => undefined),
    saveTokenId: vi.fn(async (id: string) => void store.set('id', id)),
    readTokenId: vi.fn(async () => store.get('id') ?? null),
    clearTokenId: vi.fn(async () => void store.delete('id')),
    ...over,
  };
}

const httpErr = (status: number, message: string) => ({
  isAxiosError: true,
  response: { status, data: { message } },
});

describe('registerPush', () => {
  it('registers and stores the server token id', async () => {
    const d = deps();
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(d.postToken).toHaveBeenCalledWith({
      token: 'ExponentPushToken[abc]',
      platform: 'android',
    });
    expect(d.store.get('id')).toBe('tok-1');
  });

  it('uses the permission result AFTER asking (the old hook used the pre-request status)', async () => {
    const d = deps({ getPermission: vi.fn(async () => 'undetermined' as const) });
    await expect(registerPush(d, { ask: true })).resolves.toEqual({ state: 'registered' });
    expect(d.requestPermission).toHaveBeenCalled();
  });

  it('reports unavailable without a projectId and never asks Expo for a token', async () => {
    const d = deps({ projectId: undefined });
    await expect(registerPush(d)).resolves.toEqual({
      state: 'unavailable',
      reason: 'EAS projectId nije podešen',
    });
    expect(d.getExpoToken).not.toHaveBeenCalled();
  });

  it('reports unavailable on web/simulator', async () => {
    await expect(registerPush(deps({ isDevice: false }))).resolves.toMatchObject({
      state: 'unavailable',
    });
    await expect(registerPush(deps({ platform: 'web' }))).resolves.toMatchObject({
      state: 'unavailable',
    });
  });

  it('reports denied when the user refuses', async () => {
    const d = deps({
      getPermission: vi.fn(async () => 'undetermined' as const),
      requestPermission: vi.fn(async () => 'denied' as const),
    });
    await expect(registerPush(d, { ask: true })).resolves.toEqual({ state: 'denied' });
    expect(d.postToken).not.toHaveBeenCalled();
  });

  it('reports not_entitled on a plan 403 and stores nothing', async () => {
    const d = deps({
      postToken: vi.fn(async () => {
        throw httpErr(403, "Module 'notifications' is not entitled for this tenant");
      }),
    });
    await expect(registerPush(d)).resolves.toEqual({ state: 'not_entitled' });
    expect(d.store.size).toBe(0);
  });

  it('reports a permission 403 as an error with a readable reason, not as a plan limit', async () => {
    const d = deps({
      postToken: vi.fn(async () => {
        throw httpErr(403, 'Missing permission: notifications.manage_preferences');
      }),
    });
    await expect(registerPush(d)).resolves.toEqual({
      state: 'error',
      reason: 'nalog nema dozvolu za obaveštenja',
    });
  });
});

describe('permission is asked only on request', () => {
  it('without ask: never shows the OS dialog, never posts, reports permission_needed', async () => {
    const d = deps({ getPermission: vi.fn(async () => 'undetermined' as const) });
    await expect(registerPush(d)).resolves.toEqual({ state: 'permission_needed' });
    expect(d.requestPermission).not.toHaveBeenCalled();
    expect(d.getExpoToken).not.toHaveBeenCalled();
    expect(d.postToken).not.toHaveBeenCalled();
  });

  it('without ask and permission permanently denied: denied, no dialog', async () => {
    const d = deps({ getPermission: vi.fn(async () => 'denied' as const) });
    await expect(registerPush(d)).resolves.toEqual({ state: 'denied' });
    expect(d.requestPermission).not.toHaveBeenCalled();
  });

  it('without ask but already granted: registers silently', async () => {
    const d = deps();
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(d.requestPermission).not.toHaveBeenCalled();
  });

  it('permission_needed has an honest Serbian label', () => {
    expect(pushStatusLabel({ state: 'permission_needed' })).toBe('Čeka vašu dozvolu');
  });
});

describe('feature flag', () => {
  it('OFF: builds no deps, asks nothing, posts nothing', async () => {
    const d = deps({ getPermission: vi.fn(async () => 'undetermined' as const) });
    const make = vi.fn(() => d);
    await expect(registerPushIfEnabled(false, make, { ask: true })).resolves.toBeNull();
    expect(make).not.toHaveBeenCalled();
    expect(d.requestPermission).not.toHaveBeenCalled();
    expect(d.postToken).not.toHaveBeenCalled();
  });

  it('ON: registers', async () => {
    const d = deps();
    await expect(registerPushIfEnabled(true, () => d)).resolves.toEqual({ state: 'registered' });
    expect(d.postToken).toHaveBeenCalledTimes(1);
  });
});

describe('registerPush server failures', () => {
  it('5xx: Serbian reason, stored id untouched, nothing deleted', async () => {
    const d = deps({
      postToken: vi.fn(async () => {
        throw httpErr(503, 'Service Unavailable');
      }),
    });
    d.store.set('id', 'old-1');
    const r = await registerPush(d);
    expect(r).toEqual({
      state: 'error',
      reason: 'server trenutno nije dostupan, pokušajte kasnije',
    });
    expect(d.store.get('id')).toBe('old-1');
    expect(d.deleteToken).not.toHaveBeenCalled();
  });

  it('same token registered twice: second run keeps the same id and deletes nothing', async () => {
    const d = deps();
    await registerPush(d);
    await registerPush(d);
    expect(d.postToken).toHaveBeenCalledTimes(2);
    expect(d.deleteToken).not.toHaveBeenCalled();
    expect(d.store.get('id')).toBe('tok-1');
  });
});

describe('registerPush under a licence lock', () => {
  it('shows a Serbian reason for a 402 licence refusal', async () => {
    const d = deps({
      postToken: vi.fn(async () => {
        throw {
          isAxiosError: true,
          response: {
            status: 402,
            data: { code: 'subscription_expired', message: 'Licenca je istekla ili suspendovana.' },
          },
        };
      }),
    });
    const r = await registerPush(d);
    expect(r).toEqual({
      state: 'error',
      reason: 'licenca je istekla ili nije aktivna, obaveštenja su zaključana',
    });
    expect(pushStatusLabel(r)).not.toMatch(/status code/);
  });
});

describe('registerPush with a leftover row from a previous account', () => {
  it('POST fails: the old row is NOT deleted and the stored id survives', async () => {
    const d = deps({
      postToken: vi.fn(async () => {
        throw httpErr(500, 'boom');
      }),
    });
    d.store.set('id', 'old-1');
    await expect(registerPush(d)).resolves.toMatchObject({ state: 'error' });
    expect(d.deleteToken).not.toHaveBeenCalled();
    expect(d.store.get('id')).toBe('old-1');
  });

  it('POST ok with a different id: old row is deleted after, new id is stored', async () => {
    const d = deps();
    d.store.set('id', 'old-1');
    await registerPush(d);
    expect(d.deleteToken).toHaveBeenCalledWith('old-1');
    expect(d.store.get('id')).toBe('tok-1');
  });

  it('same id returned (same account, cold start): nothing is deleted', async () => {
    const d = deps();
    d.store.set('id', 'tok-1');
    await registerPush(d);
    expect(d.deleteToken).not.toHaveBeenCalled();
    expect(d.store.get('id')).toBe('tok-1');
  });

  it('old DELETE fails (cross-account 404): still registered, new id kept', async () => {
    const d = deps({
      deleteToken: vi.fn(async () => {
        throw httpErr(404, 'Push token not found');
      }),
    });
    d.store.set('id', 'old-1');
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(d.store.get('id')).toBe('tok-1');
  });
});

describe('unregisterPush', () => {
  it('deletes the server token and forgets the id', async () => {
    const d = deps();
    d.store.set('id', 'tok-1');
    await unregisterPush(d);
    expect(d.deleteToken).toHaveBeenCalledWith('tok-1');
    expect(d.store.size).toBe(0);
  });

  it('still forgets the id when the server delete fails (logout must not be blocked)', async () => {
    const d = deps({
      deleteToken: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    d.store.set('id', 'tok-1');
    await expect(unregisterPush(d)).resolves.toBeUndefined();
    expect(d.store.size).toBe(0);
  });

  it('does nothing when no token was registered', async () => {
    const d = deps();
    await unregisterPush(d);
    expect(d.deleteToken).not.toHaveBeenCalled();
  });
});

describe('pushStatusLabel', () => {
  it('gives an honest Serbian label for every state', () => {
    expect(pushStatusLabel({ state: 'registered' })).toBe('Uključena');
    expect(pushStatusLabel({ state: 'denied' })).toMatch(/podešavanjima telefona/);
    expect(pushStatusLabel({ state: 'not_entitled' })).toMatch(/paketu/);
    expect(pushStatusLabel({ state: 'unavailable', reason: 'X' })).toBe('Nije dostupno: X');
    expect(pushStatusLabel({ state: 'error', reason: 'Y' })).toBe('Greška: Y');
  });
});
