import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const login = vi.fn();
const push = vi.fn();

// Hoisted: vi.mock factories run before the rest of the module body.
const { TenantChoiceRequiredError } = vi.hoisted(() => {
  class TenantChoiceRequiredError extends Error {
    constructor(readonly tenants: Array<{ id: string; name: string }>) {
      super('Izaberite restoran.');
    }
  }
  return { TenantChoiceRequiredError };
});

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ login }),
  TenantChoiceRequiredError,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@/components/TurnstileWidget', () => ({ default: () => null }));
vi.mock('@/hooks/useShake', () => ({ useShake: () => [{ current: null }, vi.fn()] }));

import LoginPage from '../page';

function fillAndSubmit() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'vlasnik@example.rs' } });
  fireEvent.change(screen.getByLabelText('Lozinka'), { target: { value: 'dugacka-lozinka-1' } });
  fireEvent.submit(screen.getByRole('button', { name: /Prijavi se/ }).closest('form')!);
}

describe('Prijava', () => {
  beforeEach(() => {
    login.mockReset();
    push.mockReset();
  });

  it('signs in with e-mail and password only: no restaurant is picked for the user', async () => {
    login.mockResolvedValue(undefined);
    render(<LoginPage />);
    fillAndSubmit();
    await waitFor(() => expect(push).toHaveBeenCalledWith('/'));
    expect(login).toHaveBeenCalledWith('vlasnik@example.rs', 'dugacka-lozinka-1', undefined);
  });

  it('shows "Izaberite restoran" after a 409 and re-posts with the chosen restaurant', async () => {
    login.mockRejectedValueOnce(
      new TenantChoiceRequiredError([
        { id: 't-1', name: 'Kafana Test' },
        { id: 't-2', name: 'Bistro Test' },
      ])
    );
    login.mockResolvedValueOnce(undefined);
    render(<LoginPage />);
    fillAndSubmit();

    expect(await screen.findByText('Izaberite restoran')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Kafana Test' })).toBeTruthy();
    expect(push).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bistro Test' }));
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/'));
    expect(login).toHaveBeenLastCalledWith(
      'vlasnik@example.rs',
      'dugacka-lozinka-1',
      undefined,
      't-2'
    );
  });

  it('lets the user go back from the choice step to the form', async () => {
    login.mockRejectedValueOnce(new TenantChoiceRequiredError([{ id: 't-1', name: 'Kafana' }]));
    render(<LoginPage />);
    fillAndSubmit();
    await screen.findByText('Izaberite restoran');
    fireEvent.click(screen.getByRole('button', { name: 'Nazad' }));
    expect(screen.getByLabelText('Email')).toBeTruthy();
  });

  it('shows an ordinary login error as before', async () => {
    login.mockRejectedValueOnce(new Error('Invalid email or password'));
    render(<LoginPage />);
    fillAndSubmit();
    expect(await screen.findByText('Invalid email or password')).toBeTruthy();
  });
});
