import { describe, expect, it, vi } from 'vitest';
import { registerPush, unregisterPush, type PushDeps } from './pushRegistration';

/** Records call order so "old token goes away BEFORE the new one is posted" is provable. */
function deps(initialId: string | null, over: Partial<PushDeps> = {}) {
  const calls: string[] = [];
  let stored = initialId;
  const d: PushDeps = {
    isDevice: true,
    platform: 'android',
    projectId: 'proj-1',
    getPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    getExpoToken: async () => 'ExponentPushToken[device]',
    postToken: vi.fn(async () => {
      calls.push('post');
      return { id: 'new-id' };
    }),
    deleteToken: vi.fn(async (id: string) => void calls.push(`delete:${id}`)),
    saveTokenId: vi.fn(async (id: string) => {
      calls.push(`save:${id}`);
      stored = id;
    }),
    readTokenId: async () => stored,
    clearTokenId: vi.fn(async () => {
      calls.push('clear');
      stored = null;
    }),
    ...over,
  };
  return { d, calls, stored: () => stored };
}

describe('push token on account change at the same device', () => {
  it('registers the new token first, then removes the previous account token on the backend', async () => {
    const { d, calls, stored } = deps('old-id');
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(calls).toEqual(['post', 'save:new-id', 'delete:old-id']);
    expect(stored()).toBe('new-id');
  });

  it('a failed DELETE of the old token (cross-account 404) leaves the new registration intact', async () => {
    const { d, calls } = deps('old-id', {
      deleteToken: vi.fn(async () => {
        throw new Error('401');
      }),
    });
    await expect(registerPush(d)).resolves.toEqual({ state: 'registered' });
    expect(calls).toEqual(['post', 'save:new-id']);
  });

  it('DELETE would pass but POST fails: old row is never deleted and the stored id is kept', async () => {
    const { d, calls, stored } = deps('old-id', {
      postToken: vi.fn(async () => {
        throw new Error('503');
      }),
    });
    await expect(registerPush(d)).resolves.toMatchObject({ state: 'error' });
    expect(calls).toEqual([]);
    expect(d.deleteToken).not.toHaveBeenCalled();
    expect(stored()).toBe('old-id');
  });

  it('first registration with nothing stored does not call DELETE', async () => {
    const { d } = deps(null);
    await registerPush(d);
    expect(d.deleteToken).not.toHaveBeenCalled();
  });

  it('the token body carries the device token only, never a location or tenant', async () => {
    const { d } = deps(null);
    await registerPush(d);
    expect(d.postToken).toHaveBeenCalledWith({
      token: 'ExponentPushToken[device]',
      platform: 'android',
    });
  });

  it('logout deletes the stored token and clears it locally even when DELETE fails', async () => {
    const { d, calls, stored } = deps('old-id', {
      deleteToken: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    await unregisterPush(d);
    expect(calls).toEqual(['clear']);
    expect(stored()).toBeNull();
    const ok = deps('old-id');
    await unregisterPush(ok.d);
    expect(ok.calls).toEqual(['delete:old-id', 'clear']);
  });
});
