import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * `apps/cloud-api/src/modules/central-admin/` declares controllers for audit, devices,
 * entitlement-keys, entitlements, health, locations, modules, plans, subscriptions and
 * tenants — and nothing else. There is no `central/support`, so neither
 * `GET /central/support/tickets` nor `GET /central/support/notes` exists. This screen
 * therefore must not present its rows as a live support queue, exactly like the
 * notifications screen. These tests are the guard on that.
 */

const mockListSupportTickets = vi.fn();
const mockListSupportNotes = vi.fn();
const mockListTenants = vi.fn();

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client');
  return {
    ...actual,
    centralApiClient: {
      listSupportTickets: () => mockListSupportTickets(),
      listSupportNotes: (...args: unknown[]) => mockListSupportNotes(...args),
      listTenants: (...args: unknown[]) => mockListTenants(...args),
    },
  };
});

import { SUPPORT_BACKEND_AVAILABLE } from '@/api/client';
import SupportPage from '../page';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SupportPage />
    </QueryClientProvider>
  );
}

describe('SupportPage (mock-only surface)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListSupportTickets.mockResolvedValue({
      data: [
        {
          id: 'tkt-1',
          tenantId: 'ten_001',
          tenantName: 'Kafić Central',
          subject: 'Printer ne radi',
          status: 'open',
          priority: 'high',
          createdAt: '2026-07-02T10:00:00Z',
          updatedAt: '2026-07-02T10:00:00Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    });
    mockListSupportNotes.mockResolvedValue([]);
    mockListTenants.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    });
  });

  it('declares that no real support backend exists', () => {
    expect(SUPPORT_BACKEND_AVAILABLE).toBe(false);
  });

  it('shows an unmistakable banner naming both missing endpoints', async () => {
    renderPage();

    const banner = await screen.findByTestId('support-unavailable-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.textContent).toMatch(/DEMO PODACI/);
    expect(banner.textContent).toMatch(/\/central\/support\/tickets/);
    expect(banner.textContent).toMatch(/\/central\/support\/notes/);
    expect(banner.textContent).toMatch(/ponovni pokušaj neće pomoći/);
  });

  it('marks the page title itself as MOCK', async () => {
    renderPage();
    expect(await screen.findByText('MOCK')).toBeInTheDocument();
  });

  it('tells the operator the tickets view has no backend when there are no rows', async () => {
    mockListSupportTickets.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      pageSize: 0,
      totalPages: 1,
    });
    renderPage();

    expect(
      await screen.findByText('Nema support tiketa — ovaj pregled nema backend endpoint.')
    ).toBeInTheDocument();
  });

  it('tells the operator the notes view has no backend when there are no rows', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Bilješke/ }));

    expect(
      await screen.findByText('Nema bilješki — ovaj pregled nema backend endpoint.')
    ).toBeInTheDocument();
  });
});
