import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const activateOwner = vi.fn();
const push = vi.fn();

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ activateOwner }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import ActivationPage from '../page';

function fill(password = 'dovoljno-dugacka-lozinka', confirm = password) {
  fireEvent.change(screen.getByLabelText('E-pošta'), { target: { value: 'Vlasnik@Example.rs' } });
  fireEvent.change(screen.getByLabelText('Kod iz pozivnice'), {
    target: { value: 'ABCD-EFGH-JKLM' },
  });
  fireEvent.change(screen.getByLabelText('Nova lozinka'), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Potvrda lozinke'), { target: { value: confirm } });
}
const submit = () =>
  fireEvent.submit(screen.getByRole('button', { name: /Aktiviraj nalog/ }).closest('form')!);

describe('Aktivacija naloga', () => {
  beforeEach(() => {
    activateOwner.mockReset();
    activateOwner.mockResolvedValue(undefined);
    push.mockReset();
  });

  it('sends e-mail, code and password exactly as typed and goes to the dashboard', async () => {
    render(<ActivationPage />);
    fill();
    await act(async () => {
      submit();
    });

    expect(activateOwner).toHaveBeenCalledWith(
      'Vlasnik@Example.rs',
      'ABCD-EFGH-JKLM',
      'dovoljno-dugacka-lozinka'
    );
    expect(push).toHaveBeenCalledWith('/');
  });

  it('does not send a password shorter than 12 characters', async () => {
    render(<ActivationPage />);
    fill('kratka-11ch');
    await act(async () => {
      submit();
    });

    expect(activateOwner).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('najmanje 12 znakova');
  });

  it('does not send when the confirmation differs', async () => {
    render(<ActivationPage />);
    fill('dovoljno-dugacka-lozinka', 'dovoljno-dugacka-lozinkA');
    await act(async () => {
      submit();
    });

    expect(activateOwner).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('ne poklapaju');
  });

  it('two submits in the same tick send one request', async () => {
    let resolve!: () => void;
    activateOwner.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    render(<ActivationPage />);
    fill();

    await act(async () => {
      submit();
      submit();
    });
    expect(activateOwner).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve();
    });
    expect(push).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['invite_invalid', 'nisu ispravni'],
    ['invite_used', 'već iskorišćena'],
    ['invite_expired', 'istekla'],
    ['invite_locked', 'zaključana'],
    ['parent_unavailable', 'nije dostupan'],
  ])('shows Serbian wording for %s and stays on the page', async (code, fragment) => {
    activateOwner.mockRejectedValue(Object.assign(new Error('raw english'), { code }));
    render(<ActivationPage />);
    fill();
    await act(async () => {
      submit();
    });

    const alert = screen.getByRole('alert').textContent!;
    expect(alert).toContain(fragment);
    expect(alert).not.toContain('raw english');
    expect(push).not.toHaveBeenCalled();
  });

  it('turns the throttle 429 (English, no code) into Serbian, and keeps the coded busy message', async () => {
    activateOwner.mockRejectedValueOnce(
      Object.assign(new Error('ThrottlerException: Too Many Requests'), { status: 429 })
    );
    render(<ActivationPage />);
    fill();
    await act(async () => {
      submit();
    });
    expect(screen.getByRole('alert').textContent).toContain('Previše pokušaja');
    expect(screen.getByRole('alert').textContent).not.toContain('Throttler');

    // activation_busy is also a 429 but carries the server's own Serbian text: it must win.
    activateOwner.mockRejectedValueOnce(
      Object.assign(new Error('Aktivacija je trenutno preopterećena.'), {
        status: 429,
        code: 'activation_busy',
      })
    );
    await act(async () => {
      submit();
    });
    expect(screen.getByRole('alert').textContent).toContain('preopterećena');
  });

  it('shows the server text for owner_not_created, which tells the owner not to reuse the code', async () => {
    activateOwner.mockRejectedValue(
      Object.assign(new Error('Pozivnica je iskorišćena, ali nalog nije napravljen zbog greške.'), {
        status: 503,
        code: 'owner_not_created',
      })
    );
    render(<ActivationPage />);
    fill();
    await act(async () => {
      submit();
    });
    expect(screen.getByRole('alert').textContent).toContain('nalog nije napravljen');
  });

  it('allows a retry after a refusal', async () => {
    activateOwner.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'invite_invalid' }));
    render(<ActivationPage />);
    fill();
    await act(async () => {
      submit();
    });
    await act(async () => {
      submit();
    });

    expect(activateOwner).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('never calls the user-facing product an admin', () => {
    const { container } = render(<ActivationPage />);
    expect(container.textContent!.replace(/Centralnog admina/g, '')).not.toMatch(/admin/i);
  });
});
