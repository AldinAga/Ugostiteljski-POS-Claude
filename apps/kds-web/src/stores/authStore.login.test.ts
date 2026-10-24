import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authApi } from '@/api/endpoints';
import { clearSessionMemory, getCsrfToken } from '@/utils/sessionAuth';
import { useAuthStore } from './authStore';

describe('KDS auth store login without a tenant', () => {
  beforeEach(() => {
    clearSessionMemory();
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
    vi.restoreAllMocks();
  });

  it('takes the restaurant from the session probe after a tenant-less login', async () => {
    vi.spyOn(authApi, 'login').mockResolvedValue({
      accessToken: 'x',
      expiresIn: 900,
      csrfToken: 'csrf-1',
      employee: { id: 'e1', firstName: 'A', lastName: 'B', email: 'a@b.test' },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'e1',
          firstName: 'A',
          lastName: 'B',
          email: 'a@b.test',
          tenantId: 'tenant-from-server',
          permissions: ['kds.orders.view'],
          csrfToken: 'csrf-2',
        }),
        { status: 200 }
      )
    );

    await useAuthStore.getState().login({ email: 'a@b.test', password: 'pw' });

    expect(useAuthStore.getState().user?.tenantId).toBe('tenant-from-server');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it('drops the CSRF token and session memory when the login succeeded but the session probe fails', async () => {
    vi.spyOn(authApi, 'login').mockResolvedValue({
      accessToken: 'x',
      expiresIn: 900,
      csrfToken: 'csrf-from-login',
      employee: { id: 'e1', firstName: 'A', lastName: 'B', email: 'a@b.test' },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 500 }));

    await expect(
      useAuthStore.getState().login({ email: 'a@b.test', password: 'pw' })
    ).rejects.toThrow();

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().error).toBeTruthy();
    expect(getCsrfToken()).toBeNull();
  });

  it('a 409 tenant_choice_required is a typed error, not a failed-login banner', async () => {
    vi.spyOn(authApi, 'login').mockRejectedValue(
      Object.assign(new Error('409'), {
        response: {
          status: 409,
          data: { code: 'tenant_choice_required', tenants: [{ id: 't-1', name: 'Kafana' }] },
        },
      })
    );
    const err = (await useAuthStore
      .getState()
      .login({ email: 'a@b.test', password: 'pw' })
      .catch((e: unknown) => e)) as { name: string; tenants: unknown };
    expect(err.name).toBe('TenantChoiceRequiredError');
    expect(err.tenants).toEqual([{ id: 't-1', name: 'Kafana' }]);
    expect(useAuthStore.getState().error).toBeNull();
  });
});
