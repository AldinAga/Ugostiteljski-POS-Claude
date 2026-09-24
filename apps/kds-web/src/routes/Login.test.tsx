import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Login } from './Login';
import { AuthProvider } from '@/components/AuthProvider';
import { authApi } from '@/api/endpoints';
import { useAuthStore } from '@/stores/authStore';
import { clearSessionMemory } from '@/utils/sessionAuth';

function renderApp() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/dashboard" element={<div>DASHBOARD</div>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('KDS login', () => {
  beforeEach(() => {
    clearSessionMemory();
    useAuthStore.setState({
      user: null,
      isAuthenticated: false,
      isLoading: true,
      error: null,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));
  });

  it('posts the real tenantId/email/password DTO and never synthesizes a mock token', async () => {
    const login = vi.spyOn(authApi, 'login').mockResolvedValue({
      accessToken: 'legacy-body-token',
      expiresIn: 900,
      csrfToken: 'csrf-1',
      employee: { id: 'emp-1', firstName: 'Ana', lastName: 'Anić', email: 'ana@example.com' },
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    renderApp();

    fireEvent.change(await screen.findByPlaceholderText('ID klijenta'), {
      target: { value: '11111111-1111-4111-8111-111111111111' },
    });
    fireEvent.change(screen.getByPlaceholderText('Email'), {
      target: { value: 'ana@example.com' },
    });
    fireEvent.change(screen.getByPlaceholderText('Lozinka'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Prijava' }));

    await waitFor(() => expect(screen.getByText('DASHBOARD')).toBeInTheDocument());
    expect(login).toHaveBeenCalledWith({
      tenantId: '11111111-1111-4111-8111-111111111111',
      email: 'ana@example.com',
      password: 'secret',
    });
    expect(setItem).not.toHaveBeenCalled();
  });
});
