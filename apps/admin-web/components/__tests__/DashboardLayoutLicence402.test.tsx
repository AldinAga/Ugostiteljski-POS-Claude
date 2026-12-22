import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const unauthorized = vi.fn();
vi.mock('next/navigation', () => ({
  usePathname: () => '/orders',
  useRouter: () => ({ replace: unauthorized, push: unauthorized }),
}));
vi.mock('../DashboardShell', () => ({ default: () => <p>shell</p> }));

import DashboardLayout from '@/app/(dashboard)/layout';
import { useAuthStore } from '@/stores/auth-store';
import { clearSessionMemory, setUnauthorizedHandler } from '@/utils/sessionAuth';

afterEach(() => {
  setUnauthorizedHandler(null);
  clearSessionMemory();
  vi.unstubAllGlobals();
});

describe('a 402 on /auth/me (server does not exempt it from the licence guard)', () => {
  it('shows the licence block text with retry and logout, never a login redirect', async () => {
    clearSessionMemory();
    setUnauthorizedHandler(unauthorized);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        json: async () => ({ code: 'licence_blocked', reason: 'suspended' }),
      })
    );
    render(
      <DashboardLayout>
        <p>stranica</p>
      </DashboardLayout>
    );
    await useAuthStore.getState().bootstrap();
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'Licenca je blokirana. Obratite se podršci.'
      )
    );
    expect(screen.getByRole('button', { name: /Pokušaj ponovo/ })).toBeTruthy();
    expect(screen.queryByText('stranica')).toBeNull();
    expect(unauthorized).not.toHaveBeenCalled();
  });
});
