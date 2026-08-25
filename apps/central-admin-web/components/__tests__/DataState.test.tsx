import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MockModeBanner, DataErrorState, UnavailableBanner } from '@/components/DataState';
import { ApiError } from '@/lib/api-error';

const ORIGINAL = process.env.NEXT_PUBLIC_USE_MOCK_API;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.NEXT_PUBLIC_USE_MOCK_API;
  else process.env.NEXT_PUBLIC_USE_MOCK_API = ORIGINAL;
});

describe('MockModeBanner', () => {
  it('renders nothing when the app is talking to the real API', () => {
    delete process.env.NEXT_PUBLIC_USE_MOCK_API;
    const { container } = render(<MockModeBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is unmistakable when mock mode IS on', () => {
    process.env.NEXT_PUBLIC_USE_MOCK_API = 'true';
    render(<MockModeBanner />);

    const banner = screen.getByTestId('mock-mode-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.textContent).toMatch(/DEMO PODACI/);
    expect(banner.textContent).toMatch(/NEXT_PUBLIC_USE_MOCK_API/);
    expect(banner.textContent).toMatch(/a ne stvarno stanje platforme/);
  });
});

describe('UnavailableBanner', () => {
  it('uses the shared DEMO PODACI convention and names the missing endpoint', () => {
    render(
      <UnavailableBanner endpoint="GET /central/support/tickets" testId="x-banner">
        Detalj.
      </UnavailableBanner>
    );

    const banner = screen.getByTestId('x-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.textContent).toMatch(/DEMO PODACI/);
    expect(banner.textContent).toMatch(/GET \/central\/support\/tickets/);
    expect(banner.textContent).toMatch(/ne postoji/);
  });
});

describe('DataErrorState', () => {
  it('offers a retry for a server failure and calls back when clicked', () => {
    let retried = 0;
    render(
      <DataErrorState error={new ApiError('boom', 500, '/tenants')} onRetry={() => retried++} />
    );

    const box = screen.getByTestId('data-error');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveAttribute('data-error-kind', 'server');

    fireEvent.click(screen.getByRole('button', { name: 'Pokušaj ponovo' }));
    expect(retried).toBe(1);
  });

  it('sends the operator to sign in again on 401 and does NOT offer a pointless retry', () => {
    render(
      <DataErrorState error={new ApiError('Unauthorized', 401, '/tenants')} onRetry={() => {}} />
    );

    expect(screen.getByTestId('data-error')).toHaveAttribute('data-error-kind', 'auth');
    expect(screen.getByRole('link', { name: 'Prijavi se ponovo' })).toHaveAttribute(
      'href',
      '/login'
    );
    expect(screen.queryByRole('button', { name: 'Pokušaj ponovo' })).not.toBeInTheDocument();
  });

  it('offers neither retry nor login on a 404 — waiting will never help', () => {
    render(
      <DataErrorState
        error={new ApiError('Not Found', 404, '/support/tickets')}
        onRetry={() => {}}
      />
    );

    expect(screen.getByTestId('data-error')).toHaveAttribute('data-error-kind', 'unimplemented');
    expect(screen.queryByRole('button', { name: 'Pokušaj ponovo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Prijavi se ponovo' })).not.toBeInTheDocument();
  });

  it('offers a retry when the request never reached the server at all', () => {
    render(<DataErrorState error={ApiError.network('/devices')} onRetry={() => {}} />);
    expect(screen.getByTestId('data-error')).toHaveAttribute('data-error-kind', 'network');
    expect(screen.getByRole('button', { name: 'Pokušaj ponovo' })).toBeInTheDocument();
  });
});
