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

const okResponse = {
  accessToken: 'legacy-body-token',
  expiresIn: 900,
  csrfToken: 'csrf-1',
  employee: { id: 'emp-1', firstName: 'Ana', lastName: 'Anić', email: 'ana@example.com' },
};

async function fillAndSubmit() {
  fireEvent.change(await screen.findByPlaceholderText('Email'), {
    target: { value: 'ana@example.com' },
  });
  fireEvent.change(screen.getByPlaceholderText('Lozinka'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Prijava' }));
}

/** What the API client throws for a non-2xx answer (axios error shape). */
function choiceError(tenants: unknown) {
  return Object.assign(new Error('Request failed with status code 409'), {
    isAxiosError: true,
    response: {
      status: 409,
      data: { code: 'tenant_choice_required', message: 'Izaberite restoran.', tenants },
    },
  });
}

describe('KDS login', () => {
  beforeEach(() => {
    clearSessionMemory();
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: true, error: null });
    vi.restoreAllMocks();
    // The page-load probe finds no session; once a login has set the cookie, /auth/me answers.
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              id: 'emp-1',
              firstName: 'Ana',
              lastName: 'Anić',
              email: 'ana@example.com',
              tenantId: 't-1',
              permissions: ['kds.orders.view'],
              csrfToken: 'csrf-2',
            }),
            { status: 200 }
          )
      );
  });

  it('has no tenant field and posts only e-mail and password; never synthesizes a mock token', async () => {
    const login = vi.spyOn(authApi, 'login').mockResolvedValue(okResponse);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    renderApp();

    expect(screen.queryByPlaceholderText('ID klijenta')).toBeNull();
    await fillAndSubmit();

    await waitFor(() => expect(screen.getByText('DASHBOARD')).toBeInTheDocument());
    expect(login).toHaveBeenCalledWith({ email: 'ana@example.com', password: 'secret' });
    expect(login.mock.calls[0]?.[0]).not.toHaveProperty('tenantId');
    expect(setItem).not.toHaveBeenCalled();
  });

  it('shows "Izaberite restoran" after a 409 and logs in with the chosen restaurant', async () => {
    const login = vi
      .spyOn(authApi, 'login')
      .mockRejectedValueOnce(
        choiceError([
          { id: 't-1', name: 'Kafana Test' },
          { id: 't-2', name: 'Bistro Test' },
        ])
      )
      .mockResolvedValueOnce(okResponse);
    renderApp();
    await fillAndSubmit();

    expect(await screen.findByText('Izaberite restoran')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bistro Test' }));

    await waitFor(() => expect(screen.getByText('DASHBOARD')).toBeInTheDocument());
    expect(login).toHaveBeenLastCalledWith({
      email: 'ana@example.com',
      password: 'secret',
      tenantId: 't-2',
    });
  });

  it('treats a 409 with an empty restaurant list as an ordinary failed login', async () => {
    vi.spyOn(authApi, 'login').mockRejectedValue(choiceError([]));
    renderApp();
    await fillAndSubmit();

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Izaberite restoran')).toBeNull();
  });

  it('can go back from the choice step', async () => {
    vi.spyOn(authApi, 'login').mockRejectedValueOnce(choiceError([{ id: 't-1', name: 'Kafana' }]));
    renderApp();
    await fillAndSubmit();
    await screen.findByText('Izaberite restoran');
    fireEvent.click(screen.getByRole('button', { name: 'Nazad' }));
    expect(screen.getByPlaceholderText('Email')).toBeInTheDocument();
  });

  it('gives the email and password fields an accessible name beyond the placeholder', async () => {
    renderApp();
    expect(await screen.findByLabelText('Email')).toBeInTheDocument();
    expect(screen.getByLabelText('Lozinka')).toBeInTheDocument();
  });
});
