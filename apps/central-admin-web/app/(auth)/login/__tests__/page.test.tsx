import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockPush = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

const mockLogin = vi.fn();
const mockVerifyMfa = vi.fn();
const mockBootstrapSession = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    login: (...args: unknown[]) => mockLogin(...args),
    verifyMfa: (...args: unknown[]) => mockVerifyMfa(...args),
  },
}));

vi.mock('@/utils/sessionAuth', () => ({
  acceptSession: vi.fn(),
  bootstrapSession: (...args: unknown[]) => mockBootstrapSession(...args),
  clearSessionMemory: vi.fn(),
  markSessionUnauthenticated: vi.fn(),
  notifyUnauthorized: vi.fn(),
}));

import LoginPage from '../page';
import { useAuthStore } from '@/stores/auth-store';

function resetStore() {
  useAuthStore.setState({
    user: null,
    isAuthenticated: false,
    isLoading: false,
    hasBootstrapped: false,
    error: null,
    pendingMfaToken: null,
    pendingMfaEmail: null,
  });
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBootstrapSession.mockResolvedValue({
      id: 'central-1',
      email: 'admin@central.pos',
      displayName: 'Central Admin',
      role: 'super_admin',
      csrfToken: 'csrf-1',
    });
    resetStore();
  });

  it('logs in directly and navigates to /dashboard when MFA is not required', async () => {
    mockLogin.mockResolvedValue({ token: 'real-jwt', expiresIn: 3600 });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'admin@central.pos' },
    });
    fireEvent.change(screen.getByLabelText('Lozinka'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Prijavi se' }));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dashboard'));
    // Third arg is the Turnstile token — undefined when the widget is disabled.
    expect(mockLogin).toHaveBeenCalledWith('admin@central.pos', 'secret', undefined);
  });

  it('switches to the MFA code prompt instead of navigating when MFA is required', async () => {
    mockLogin.mockResolvedValue({
      mfaRequired: true,
      pendingToken: 'pending-abc',
      expiresIn: 300,
    });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'admin@central.pos' },
    });
    fireEvent.change(screen.getByLabelText('Lozinka'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Prijavi se' }));

    expect(await screen.findByText('Dvofaktorska verifikacija')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Kod'), { target: { value: '123456' } });
    mockVerifyMfa.mockResolvedValue({ token: 'real-jwt-2', expiresIn: 3600 });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/dashboard'));
    expect(mockVerifyMfa).toHaveBeenCalledWith('pending-abc', '123456');
  });

  it('shows an error and stays on the code prompt when the MFA code is rejected', async () => {
    mockLogin.mockResolvedValue({
      mfaRequired: true,
      pendingToken: 'pending-abc',
      expiresIn: 300,
    });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'admin@central.pos' },
    });
    fireEvent.change(screen.getByLabelText('Lozinka'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Prijavi se' }));
    await screen.findByText('Dvofaktorska verifikacija');

    mockVerifyMfa.mockRejectedValue(new Error('Invalid code'));
    fireEvent.change(screen.getByLabelText('Kod'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));

    expect(await screen.findByText('Neispravan kod. Pokušajte ponovo.')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('returns to the login form when "Nazad na prijavu" is clicked', async () => {
    mockLogin.mockResolvedValue({
      mfaRequired: true,
      pendingToken: 'pending-abc',
      expiresIn: 300,
    });
    render(<LoginPage />);

    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'admin@central.pos' },
    });
    fireEvent.change(screen.getByLabelText('Lozinka'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Prijavi se' }));
    await screen.findByText('Dvofaktorska verifikacija');

    fireEvent.click(screen.getByRole('button', { name: 'Nazad na prijavu' }));

    expect(await screen.findByText('Prijava')).toBeInTheDocument();
    expect(useAuthStore.getState().pendingMfaToken).toBeNull();
  });
});
