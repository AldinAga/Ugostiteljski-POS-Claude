import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';

const login = vi.fn();
const push = vi.fn();

// Hoisted: vi.mock factories run before the rest of the module body.
const { TenantChoiceRequiredError, widget } = vi.hoisted(() => {
  class TenantChoiceRequiredError extends Error {
    constructor(readonly tenants: Array<{ id: string; name: string }>) {
      super('Izaberite restoran.');
    }
  }
  return {
    TenantChoiceRequiredError,
    // What the fake Turnstile widget reports: whether it is enabled, how many times it was
    // mounted (a remount = a fresh challenge) and the latest token callback.
    widget: {
      enabled: false,
      mounts: 0,
      emit: (_token: string | null) => {},
    },
  };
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
vi.mock('@/components/TurnstileWidget', () => ({
  default: function TurnstileWidgetMock({
    onToken,
    onEnabled,
  }: {
    onToken: (t: string | null) => void;
    onEnabled?: (enabled: boolean) => void;
  }) {
    useEffect(() => {
      widget.mounts += 1;
      widget.emit = onToken;
      onEnabled?.(widget.enabled);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return null;
  },
}));
vi.mock('@/hooks/useShake', () => ({ useShake: () => [{ current: null }, vi.fn()] }));

import LoginPage from '../page';

function fillAndSubmit() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'vlasnik@example.rs' } });
  fireEvent.change(screen.getByLabelText('Lozinka'), { target: { value: 'dugacka-lozinka-1' } });
  fireEvent.submit(screen.getByRole('button', { name: /Prijavi se/ }).closest('form')!);
}
// The widget counts a mount in a passive effect, which may flush after the DOM it belongs to is
// already visible: wait for the count instead of reading it right after an async action.
const mounted = (n: number) => waitFor(() => expect(widget.mounts).toBe(n));
const twoRestaurants = () =>
  new TenantChoiceRequiredError([
    { id: 't-1', name: 'Kafana Test' },
    { id: 't-2', name: 'Bistro Test' },
  ]);

describe('Prijava', () => {
  beforeEach(() => {
    login.mockReset();
    push.mockReset();
    widget.enabled = false;
    widget.mounts = 0;
    widget.emit = () => {};
  });

  it('signs in with e-mail and password only: no restaurant is picked for the user', async () => {
    login.mockResolvedValue(undefined);
    render(<LoginPage />);
    fillAndSubmit();
    await waitFor(() => expect(push).toHaveBeenCalledWith('/'));
    expect(login).toHaveBeenCalledWith('vlasnik@example.rs', 'dugacka-lozinka-1', undefined);
  });

  it('shows "Izaberite restoran" after a 409 and re-posts with the chosen restaurant', async () => {
    login.mockRejectedValueOnce(twoRestaurants());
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
    login.mockRejectedValueOnce(twoRestaurants());
    render(<LoginPage />);
    fillAndSubmit();
    await screen.findByText('Izaberite restoran');
    fireEvent.click(screen.getByRole('button', { name: 'Nazad' }));
    expect(screen.getByLabelText('Email')).toBeTruthy();
  });

  it('shows an ordinary login error as before, announced as an alert', async () => {
    login.mockRejectedValueOnce(new Error('Invalid email or password'));
    render(<LoginPage />);
    fillAndSubmit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Invalid email or password');
  });

  describe('Turnstile (a token is single use)', () => {
    it('after a failure outside the 409 path the token is dropped and the widget remounted', async () => {
      widget.enabled = true;
      login.mockRejectedValueOnce(new Error('Neispravan email ili lozinka.'));
      login.mockResolvedValueOnce(undefined);
      render(<LoginPage />);
      await mounted(1);

      act(() => widget.emit('token-1'));
      fillAndSubmit();
      await screen.findByRole('alert');
      expect(login).toHaveBeenLastCalledWith('vlasnik@example.rs', 'dugacka-lozinka-1', 'token-1');
      await mounted(2); // fresh challenge

      // The spent token must not ride along on the next attempt.
      fillAndSubmit();
      await waitFor(() => expect(push).toHaveBeenCalled());
      expect(login).toHaveBeenLastCalledWith('vlasnik@example.rs', 'dugacka-lozinka-1', undefined);
    });

    it('with Turnstile on, the restaurant buttons stay disabled until a fresh token exists', async () => {
      widget.enabled = true;
      login.mockRejectedValueOnce(twoRestaurants());
      render(<LoginPage />);
      await mounted(1);
      act(() => widget.emit('token-1'));
      fillAndSubmit();

      const button = await screen.findByRole('button', { name: 'Kafana Test' });
      expect((button as HTMLButtonElement).disabled).toBe(true);

      await mounted(2); // the choice step mounts its own widget
      act(() => widget.emit('token-2'));
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    });

    it('with Turnstile off the restaurant buttons are usable straight away', async () => {
      login.mockRejectedValueOnce(twoRestaurants());
      render(<LoginPage />);
      fillAndSubmit();
      const button = await screen.findByRole('button', { name: 'Kafana Test' });
      expect((button as HTMLButtonElement).disabled).toBe(false);
    });

    it('a failure in the choice step drops the token too', async () => {
      widget.enabled = true;
      login.mockRejectedValueOnce(twoRestaurants());
      login.mockRejectedValueOnce(new Error('Turnstile verifikacija nije uspela.'));
      render(<LoginPage />);
      await mounted(1);
      act(() => widget.emit('token-1'));
      fillAndSubmit();
      await screen.findByText('Izaberite restoran');
      await mounted(2); // the choice step mounts its own widget
      act(() => widget.emit('token-2'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Kafana Test' }));
      });
      expect((await screen.findByRole('alert')).textContent).toMatch(/Turnstile/);
      await mounted(3);
      expect(
        (screen.getByRole('button', { name: 'Kafana Test' }) as HTMLButtonElement).disabled
      ).toBe(true);
    });
  });

  describe('accessibility of the choice step', () => {
    it('moves focus to the heading when the step appears', async () => {
      login.mockRejectedValueOnce(twoRestaurants());
      render(<LoginPage />);
      fillAndSubmit();
      const heading = await screen.findByRole('heading', { name: 'Izaberite restoran' });
      await waitFor(() => expect(document.activeElement).toBe(heading));
      expect(heading.getAttribute('tabindex')).toBe('-1');
    });

    it('groups the restaurants under the heading and announces errors', async () => {
      login.mockRejectedValueOnce(twoRestaurants());
      login.mockRejectedValueOnce(new Error('Prijava nije uspela.'));
      render(<LoginPage />);
      fillAndSubmit();
      const heading = await screen.findByRole('heading', { name: 'Izaberite restoran' });
      const group = screen.getByRole('group');
      expect(group.getAttribute('aria-labelledby')).toBe(heading.id);
      expect(heading.id).not.toBe('');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Kafana Test' }));
      });
      expect((await screen.findByRole('alert')).textContent).toBe('Prijava nije uspela.');
    });
  });
});
