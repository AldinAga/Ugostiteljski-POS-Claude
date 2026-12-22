import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authApi } from '@/api/endpoints';
import { clearSessionMemory } from '@/utils/sessionAuth';
import { useAuthStore } from './authStore';

describe('KDS auth store', () => {
  beforeEach(() => {
    clearSessionMemory();
    useAuthStore.setState({
      user: null,
      isAuthenticated: false,
      isLoading: false,
      error: null,
    });
    vi.restoreAllMocks();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('sign-out and forced session clear remove saved boards, and only those', async () => {
    const seed = () => {
      localStorage.setItem('kds_board_cache:t1:l1:s1', '{}');
      localStorage.setItem('kds_board_cache:t1:l1:expo', '{}');
      localStorage.setItem('till_other', 'keep');
    };
    seed();
    vi.spyOn(authApi, 'logout').mockResolvedValue(undefined as never);
    await useAuthStore.getState().logout();
    expect(localStorage.getItem('kds_board_cache:t1:l1:s1')).toBeNull();
    expect(localStorage.getItem('kds_board_cache:t1:l1:expo')).toBeNull();
    expect(localStorage.getItem('till_other')).toBe('keep');

    seed();
    useAuthStore.getState().clearSession();
    expect(localStorage.getItem('kds_board_cache:t1:l1:s1')).toBeNull();
    expect(localStorage.getItem('till_other')).toBe('keep');
    localStorage.clear();
  });

  it('waits for server logout before clearing UI state and removes session API caches', async () => {
    useAuthStore.setState({
      user: {
        id: 'e1',
        firstName: 'A',
        lastName: 'B',
        email: 'a@b.test',
        tenantId: 't1',
        permissions: [],
      },
      isAuthenticated: true,
    });
    let resolveLogout!: () => void;
    vi.spyOn(authApi, 'logout').mockImplementation(
      () => new Promise<void>((resolve) => (resolveLogout = resolve))
    );
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['api-cache', 'unrelated-cache']),
      delete: deleteCache,
    });

    const logout = useAuthStore.getState().logout();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    resolveLogout();
    await logout;

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(deleteCache).toHaveBeenCalledWith('api-cache');
    expect(deleteCache).not.toHaveBeenCalledWith('unrelated-cache');
  });

  it('fails an offline bootstrap closed instead of restoring a stored identity', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    await useAuthStore.getState().bootstrap();
    expect(useAuthStore.getState()).toMatchObject({
      user: null,
      isAuthenticated: false,
      isLoading: false,
    });
  });
});
