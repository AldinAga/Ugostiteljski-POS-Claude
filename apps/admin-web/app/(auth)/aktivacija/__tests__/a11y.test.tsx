/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ activateOwner: vi.fn() }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import ActivationPage from '../page';

const LABELS = ['E-pošta', 'Kod iz pozivnice', 'Nova lozinka', 'Potvrda lozinke'];

describe('Aktivacija: pristupačnost', () => {
  it('every field is at least 40px high', () => {
    render(<ActivationPage />);
    for (const label of LABELS) {
      expect(screen.getByLabelText(label).className).toContain('min-h-10');
    }
  });

  it('the password rule is read with the field', () => {
    render(<ActivationPage />);
    const hintId = screen.getByLabelText('Nova lozinka').getAttribute('aria-describedby');
    expect(document.getElementById(hintId!.split(' ')[0])!.textContent).toContain('Najmanje 12');
  });

  it('a validation error is announced and tied to every field', () => {
    render(<ActivationPage />);
    fireEvent.change(screen.getByLabelText('Nova lozinka'), { target: { value: 'kratka' } });
    fireEvent.submit(screen.getByRole('button', { name: /Aktiviraj nalog/ }).closest('form')!);
    const alert = screen.getByRole('alert');
    expect(alert.id).not.toBe('');
    for (const label of LABELS) {
      const field = screen.getByLabelText(label);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(field.getAttribute('aria-describedby')).toContain(alert.id);
    }
  });
});
