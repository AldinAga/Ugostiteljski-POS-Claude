import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ApiError } from '@/lib/api-error';

/**
 * The bug: a failed `GET /central/tenants` fell straight through to the table and the
 * operator saw "Nema pronađenih tenanta" — i.e. the app asserted that this platform has
 * no tenants, when in truth it had not heard back from the API at all. These tests are
 * the guard on the distinction.
 */

const mockListTenants = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    listTenants: (...args: unknown[]) => mockListTenants(...args),
  },
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import TenantsPage from '../page';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantsPage />
    </QueryClientProvider>
  );
}

const EMPTY = { data: [], total: 0, page: 1, pageSize: 25, totalPages: 1 };

describe('TenantsPage failure vs. emptiness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a genuine empty result as an empty table, not an error', async () => {
    mockListTenants.mockResolvedValue(EMPTY);
    renderPage();

    expect(await screen.findByText('Nema pronađenih klijenata')).toBeInTheDocument();
    expect(screen.queryByTestId('tenants-error')).not.toBeInTheDocument();
  });

  it('does NOT claim "nema tenanta" when the request failed', async () => {
    mockListTenants.mockRejectedValue(new ApiError('boom', 503, '/tenants'));
    renderPage();

    const box = await screen.findByTestId('tenants-error');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveAttribute('data-error-kind', 'server');
    expect(screen.queryByText('Nema pronađenih klijenata')).not.toBeInTheDocument();
  });

  it('retries the request when the operator asks it to', async () => {
    mockListTenants.mockRejectedValueOnce(new ApiError('boom', 503, '/tenants'));
    renderPage();

    await screen.findByTestId('tenants-error');
    expect(mockListTenants).toHaveBeenCalledTimes(1);

    mockListTenants.mockResolvedValue(EMPTY);
    fireEvent.click(screen.getByRole('button', { name: 'Pokušaj ponovo' }));

    await waitFor(() => expect(screen.queryByTestId('tenants-error')).not.toBeInTheDocument());
    expect(mockListTenants.mock.calls.length).toBeGreaterThan(1);
  });

  it('points an unauthenticated operator at the login screen instead of a retry', async () => {
    mockListTenants.mockRejectedValue(new ApiError('Unauthorized', 401, '/tenants'));
    renderPage();

    const box = await screen.findByTestId('tenants-error');
    expect(box).toHaveAttribute('data-error-kind', 'auth');
    expect(screen.getByRole('link', { name: 'Prijavi se ponovo' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pokušaj ponovo' })).not.toBeInTheDocument();
  });

  it('says a 404 route is unimplemented rather than inviting a pointless retry', async () => {
    mockListTenants.mockRejectedValue(new ApiError('Not Found', 404, '/tenants'));
    renderPage();

    const box = await screen.findByTestId('tenants-error');
    expect(box).toHaveAttribute('data-error-kind', 'unimplemented');
    expect(box.textContent).toMatch(/neće pomoći/);
  });
});
