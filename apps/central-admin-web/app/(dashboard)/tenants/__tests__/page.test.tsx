import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MAX_PAGE_SIZE } from '@/lib/pagination';

/**
 * Regression cover for the "Prethodna/Sljedeća both call refetch()" bug: the
 * list pages had no page state at all, so both buttons re-fetched page 1
 * forever. These tests assert the page number actually travels to the API
 * client, and that the buttons are bounded by the envelope's `totalPages`.
 */

const TOTAL = 60;
const PAGE_SIZE = 25;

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

function tenantPage(page: number, pageSize: number, total = TOTAL) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const start = (page - 1) * pageSize;
  const rows = Array.from({ length: Math.max(0, Math.min(pageSize, total - start)) }, (_, i) => ({
    id: `tenant-${start + i}`,
    slug: `tenant-${start + i}`,
    displayName: `Tenant ${start + i}`,
    legalName: `Tenant ${start + i} d.o.o.`,
    planName: 'PRO',
    locationCount: 1,
    deviceCount: 2,
    subscriptionStatus: 'ACTIVE',
    technicalStatus: 'ACTIVE',
    validUntil: null,
  }));
  return { data: rows, total, page, pageSize, totalPages };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantsPage />
    </QueryClientProvider>
  );
}

function lastParams() {
  const call = mockListTenants.mock.calls[mockListTenants.mock.calls.length - 1];
  return call[1] as { page: number; pageSize: number };
}

describe('TenantsPage pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListTenants.mockImplementation(
      (_q: string | undefined, params: { page: number; pageSize: number }) =>
        Promise.resolve(tenantPage(params.page, params.pageSize))
    );
  });

  it('requests page 1 with a pageSize within the server-enforced maximum', async () => {
    renderPage();
    await screen.findByText('Tenant 0');

    expect(mockListTenants).toHaveBeenCalled();
    const params = lastParams();
    expect(params.page).toBe(1);
    expect(params.pageSize).toBeGreaterThanOrEqual(1);
    expect(params.pageSize).toBeLessThanOrEqual(MAX_PAGE_SIZE);
  });

  it('disables "Prethodna" on the first page and enables "Sljedeća"', async () => {
    renderPage();
    await screen.findByText('Tenant 0');

    expect(screen.getByRole('button', { name: 'Prethodna stranica' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sljedeća stranica' })).not.toBeDisabled();
  });

  it('advances the page state and sends the new page number to the API', async () => {
    renderPage();
    await screen.findByText('Tenant 0');

    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća stranica' }));

    await screen.findByText(`Tenant ${PAGE_SIZE}`);
    await waitFor(() => expect(lastParams().page).toBe(2));
    expect(screen.getByText(/Stranica 2 od 3/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Prethodna stranica' })).not.toBeDisabled();
  });

  it('goes back a page with "Prethodna"', async () => {
    renderPage();
    await screen.findByText('Tenant 0');

    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća stranica' }));
    await screen.findByText(/Stranica 2 od 3/);
    expect(lastParams().page).toBe(2);

    // Page 1 is still in the react-query cache (its key is `[..., 1, pageSize]`),
    // so going back renders it without a second network call — the point is that
    // the page state moved, not that we re-fetched.
    fireEvent.click(screen.getByRole('button', { name: 'Prethodna stranica' }));
    await screen.findByText(/Stranica 1 od 3/);
    expect(screen.getByText('Tenant 0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Prethodna stranica' })).toBeDisabled();
  });

  it('disables "Sljedeća" on the last page so the user cannot page into an empty result', async () => {
    renderPage();
    await screen.findByText('Tenant 0');

    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća stranica' }));
    await screen.findByText(/Stranica 2 od 3/);
    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća stranica' }));
    await screen.findByText(/Stranica 3 od 3/);

    expect(lastParams().page).toBe(3);
    expect(screen.getByRole('button', { name: 'Sljedeća stranica' })).toBeDisabled();
  });

  it('resets to page 1 when the search term changes', async () => {
    renderPage();
    await screen.findByText('Tenant 0');

    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća stranica' }));
    await screen.findByText(/Stranica 2 od 3/);

    fireEvent.change(screen.getByPlaceholderText('Pretraži klijente...'), {
      target: { value: 'kafic' },
    });

    await waitFor(() => {
      const call = mockListTenants.mock.calls[mockListTenants.mock.calls.length - 1];
      expect(call[0]).toBe('kafic');
      expect((call[1] as { page: number }).page).toBe(1);
    });
  });
});
