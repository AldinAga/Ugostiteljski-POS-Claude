/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const login = vi.fn();

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ login }),
  TenantChoiceRequiredError: class extends Error {},
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/components/TurnstileWidget', () => ({ default: () => null }));

import LoginPage from '../page';

describe('Prijava: pristupačnost', () => {
  it('fields carry autocomplete tokens and 40px height', () => {
    render(<LoginPage />);
    const email = screen.getByLabelText('Email');
    const password = screen.getByLabelText('Lozinka');
    expect(email.getAttribute('autocomplete')).toBe('username');
    expect(password.getAttribute('autocomplete')).toBe('current-password');
    expect(email.className).toContain('min-h-11');
    expect(password.className).toContain('min-h-11');
  });

  it('a refused login is announced and tied to both fields', async () => {
    login.mockRejectedValue(new Error('Neispravan email ili lozinka.'));
    render(<LoginPage />);
    const email = screen.getByLabelText('Email');
    const password = screen.getByLabelText('Lozinka');
    expect(email.getAttribute('aria-invalid')).toBeNull();
    fireEvent.change(email, { target: { value: 'a@b.rs' } });
    fireEvent.change(password, { target: { value: 'x' } });
    fireEvent.submit(email.closest('form')!);
    const alert = await waitFor(() => screen.getByRole('alert'));
    for (const field of [email, password]) {
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(field.getAttribute('aria-describedby')).toBe(alert.id);
    }
    expect(alert.id).not.toBe('');
  });
});
