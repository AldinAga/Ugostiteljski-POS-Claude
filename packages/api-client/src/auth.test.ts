import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryTokenStorage, AuthManager } from './auth';
import type { AuthTokens } from './types';

function makeTokens(overrides: Partial<AuthTokens> = {}): AuthTokens {
  return {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  } as AuthTokens;
}

describe('MemoryTokenStorage', () => {
  it('starts empty and round-trips set/get/clear', () => {
    const storage = new MemoryTokenStorage();
    expect(storage.get()).toBeNull();

    const tokens = makeTokens();
    storage.set(tokens);
    expect(storage.get()).toEqual(tokens);

    storage.clear();
    expect(storage.get()).toBeNull();
  });
});

describe('AuthManager', () => {
  let storage: MemoryTokenStorage;

  beforeEach(() => {
    storage = new MemoryTokenStorage();
  });

  it('getTokens() reads through to the underlying storage', () => {
    const tokens = makeTokens();
    storage.set(tokens);
    const manager = new AuthManager({ storage, refreshHandler: vi.fn() });
    expect(manager.getTokens()).toEqual(tokens);
  });

  it('isExpired() is false when there are no tokens (nothing to be expired)', () => {
    const manager = new AuthManager({ storage, refreshHandler: vi.fn() });
    expect(manager.isExpired()).toBe(false);
  });

  it('isExpired() reflects the accessTokenExpiresAt timestamp', () => {
    storage.set(makeTokens({ accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString() }));
    const manager = new AuthManager({ storage, refreshHandler: vi.fn() });
    expect(manager.isExpired()).toBe(true);

    storage.set(makeTokens({ accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }));
    expect(manager.isExpired()).toBe(false);
  });

  it('ensureValidTokens() returns the current tokens without refreshing when still fresh', async () => {
    const tokens = makeTokens({
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    storage.set(tokens);
    const refreshHandler = vi.fn();
    const manager = new AuthManager({ storage, refreshHandler });

    const result = await manager.ensureValidTokens();
    expect(result).toEqual(tokens);
    expect(refreshHandler).not.toHaveBeenCalled();
  });

  it('ensureValidTokens() refreshes when the access token is near expiry', async () => {
    storage.set(makeTokens({ accessTokenExpiresAt: new Date(Date.now() + 1000).toISOString() }));
    const fresh = makeTokens({ accessToken: 'access-2' });
    const refreshHandler = vi.fn().mockResolvedValue(fresh);
    const manager = new AuthManager({ storage, refreshHandler });

    const result = await manager.ensureValidTokens();
    expect(refreshHandler).toHaveBeenCalledWith('refresh-1');
    expect(result).toEqual(fresh);
    expect(storage.get()).toEqual(fresh);
  });

  it('ensureValidTokens() returns null when there are no stored tokens', async () => {
    const manager = new AuthManager({ storage, refreshHandler: vi.fn() });
    expect(await manager.ensureValidTokens()).toBeNull();
  });

  it('refresh() de-duplicates concurrent callers into a single in-flight refresh', async () => {
    storage.set(makeTokens());
    let resolveRefresh!: (tokens: AuthTokens) => void;
    const refreshHandler = vi.fn(
      () =>
        new Promise<AuthTokens>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const manager = new AuthManager({ storage, refreshHandler });

    const first = manager.refresh();
    const second = manager.refresh();

    // Let the pending storage.get() await inside doRefresh() resolve so the
    // handler actually gets invoked before we resolve it from outside.
    await Promise.resolve();
    await Promise.resolve();

    const fresh = makeTokens({ accessToken: 'access-concurrent' });
    resolveRefresh(fresh);

    await expect(first).resolves.toEqual(fresh);
    await expect(second).resolves.toEqual(fresh);
    // Both callers shared one in-flight refresh instead of hitting the backend twice.
    expect(refreshHandler).toHaveBeenCalledTimes(1);
  });

  it('refresh() clears storage and calls onRefreshFailed when there is no refresh token', async () => {
    storage.set(makeTokens({ refreshToken: undefined as never }));
    const onRefreshFailed = vi.fn();
    const manager = new AuthManager({ storage, refreshHandler: vi.fn(), onRefreshFailed });

    await expect(manager.refresh()).rejects.toThrow('No refresh token available');
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it('refresh() clears storage and calls onRefreshFailed when the handler rejects', async () => {
    storage.set(makeTokens());
    const onRefreshFailed = vi.fn();
    const refreshHandler = vi.fn().mockRejectedValue(new Error('refresh endpoint down'));
    const manager = new AuthManager({ storage, refreshHandler, onRefreshFailed });

    await expect(manager.refresh()).rejects.toThrow('refresh endpoint down');
    expect(storage.get()).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it('current user is a simple in-memory getter/setter', () => {
    const manager = new AuthManager({ storage, refreshHandler: vi.fn() });
    expect(manager.getCurrentUser()).toBeNull();
    const user = { id: 'u1' } as never;
    manager.setCurrentUser(user);
    expect(manager.getCurrentUser()).toBe(user);
  });
});
