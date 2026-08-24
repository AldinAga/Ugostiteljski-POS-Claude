import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MAX_PAGE_SIZE } from '@/lib/pagination';

/**
 * `/central/locations` is now a real cross-tenant endpoint (CentralLocationController /
 * CentralLocationService). These tests cover what the page owes it: the pagination
 * params actually travel to the API client, and the search term is sent as `q` for the
 * SERVER to match — the page must not filter the rows it happens to be holding, which
 * is what made a hit on page 4 invisible from page 1.
 */

const TOTAL = 60;
const PAGE_SIZE = 25;

const mockListLocations = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    listLocations: (...args: unknown[]) => mockListLocations(...args),
  },
}));

import LocationsPage from '../page';

function locationPage(page: number, pageSize: number, total = TOTAL) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const start = (page - 1) * pageSize;
  const rows = Array.from({ length: Math.max(0, Math.min(pageSize, total - start)) }, (_, i) => ({
    id: `loc-${start + i}`,
    tenantId: 'tenant-1',
    tenantName: 'Tenant One',
    displayName: `Lokacija ${start + i}`,
    code: `L${start + i}`,
    timezone: 'Europe/Belgrade',
    addressLine: null,
    city: 'Beograd',
    country: 'RS',
    technicalStatus: 'ACTIVE',
    gatewayStatus: undefined,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  return { data: rows, total, page, pageSize, totalPages };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LocationsPage />
    </QueryClientProvider>
  );
}

function lastCall() {
  const calls = mockListLocations.mock.calls;
  return calls[calls.length - 1] as [
    string | undefined,
    string | undefined,
    { page: number; pageSize: number },
  ];
}

describe('LocationsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListLocations.mockImplementation(
      (
        _tenantId: string | undefined,
        _q: string | undefined,
        params: { page: number; pageSize: number }
      ) => Promise.resolve(locationPage(params.page, params.pageSize))
    );
  });

  it('renders the real rows the API returned', async () => {
    renderPage();
    expect(await screen.findByText('Lokacija 0')).toBeInTheDocument();
    expect(screen.getAllByText('Tenant One').length).toBe(PAGE_SIZE);
  });

  it('requests page 1 with a pageSize within the server-enforced maximum', async () => {
    renderPage();
    await screen.findByText('Lokacija 0');

    const [, , params] = lastCall();
    expect(params.page).toBe(1);
    expect(params.pageSize).toBeLessThanOrEqual(MAX_PAGE_SIZE);
    expect(params.pageSize).toBe(PAGE_SIZE);
  });

  it('sends the next page number to the API when Sljedeća is clicked', async () => {
    renderPage();
    await screen.findByText('Lokacija 0');

    fireEvent.click(screen.getByLabelText('Sljedeća stranica'));

    await waitFor(() => expect(lastCall()[2].page).toBe(2));
    expect(await screen.findByText('Lokacija 25')).toBeInTheDocument();
  });

  it('sends the search term to the server as `q` instead of filtering the current page', async () => {
    renderPage();
    await screen.findByText('Lokacija 0');

    fireEvent.change(screen.getByPlaceholderText('Pretraži lokacije...'), {
      target: { value: 'Beograd' },
    });

    await waitFor(() => expect(lastCall()[1]).toBe('Beograd'));
  });

  it('resets to page 1 when the search term changes', async () => {
    renderPage();
    await screen.findByText('Lokacija 0');

    fireEvent.click(screen.getByLabelText('Sljedeća stranica'));
    await waitFor(() => expect(lastCall()[2].page).toBe(2));

    fireEvent.change(screen.getByPlaceholderText('Pretraži lokacije...'), {
      target: { value: 'Centar' },
    });

    await waitFor(() => {
      const [, q, params] = lastCall();
      expect(q).toBe('Centar');
      expect(params.page).toBe(1);
    });
  });

  it('shows the envelope totals and bounds the controls by totalPages', async () => {
    mockListLocations.mockImplementation(
      (_t: unknown, _q: unknown, params: { page: number; pageSize: number }) =>
        Promise.resolve(locationPage(params.page, params.pageSize, 10))
    );
    renderPage();
    await screen.findByText('Lokacija 0');

    expect(screen.getByText(/Stranica 1 od 1 — Ukupno: 10/)).toBeInTheDocument();
    expect(screen.getByLabelText('Sljedeća stranica')).toBeDisabled();
    expect(screen.getByLabelText('Prethodna stranica')).toBeDisabled();
  });
});
