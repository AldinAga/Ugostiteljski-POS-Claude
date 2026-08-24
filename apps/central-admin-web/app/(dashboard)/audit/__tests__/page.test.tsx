import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MAX_PAGE_SIZE } from '@/lib/pagination';

/**
 * `/central/audit` is now backed by the real `audit_logs` table
 * (CentralAuditController / CentralAuditService). These tests cover that the page
 * pages and searches against the SERVER rather than over the rows it is holding, and
 * that it renders a row exactly as the API described it — including the fields the
 * table legitimately has no value for, which must show "—" and never a placeholder.
 */

const TOTAL = 60;
const PAGE_SIZE = 25;

const mockListAudit = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    listAudit: (...args: unknown[]) => mockListAudit(...args),
  },
}));

import AuditPage from '../page';

function auditPage(page: number, pageSize: number, total = TOTAL) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const start = (page - 1) * pageSize;
  const rows = Array.from({ length: Math.max(0, Math.min(pageSize, total - start)) }, (_, i) => ({
    id: `aud-${start + i}`,
    actorId: `actor-${start + i}`,
    actorType: 'EMPLOYEE',
    actorName: null,
    tenantId: 'tenant-1',
    tenantName: 'Bistro Luna',
    locationId: null,
    action: `order.void.${start + i}`,
    entityType: 'order',
    entityId: `ord-${start + i}`,
    reason: null,
    ip: '10.0.0.12',
    createdAt: '2026-07-02T10:00:00Z',
  }));
  return { data: rows, total, page, pageSize, totalPages };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AuditPage />
    </QueryClientProvider>
  );
}

function lastCall() {
  const calls = mockListAudit.mock.calls;
  return calls[calls.length - 1] as [
    string | undefined,
    string | undefined,
    { page: number; pageSize: number },
  ];
}

describe('AuditPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListAudit.mockImplementation(
      (
        _tenantId: string | undefined,
        _q: string | undefined,
        params: { page: number; pageSize: number }
      ) => Promise.resolve(auditPage(params.page, params.pageSize))
    );
  });

  it('renders the real audit rows the API returned', async () => {
    renderPage();
    expect((await screen.findAllByText('order.void.0')).length).toBe(2);
    expect(screen.getAllByText('actor-0').length).toBeGreaterThan(0);
    expect(screen.getAllByText('order:ord-0').length).toBe(1);
  });

  it('requests page 1 with a pageSize within the server-enforced maximum', async () => {
    renderPage();
    await screen.findAllByText('order.void.0');

    const [, , params] = lastCall();
    expect(params.page).toBe(1);
    expect(params.pageSize).toBeLessThanOrEqual(MAX_PAGE_SIZE);
    expect(params.pageSize).toBe(PAGE_SIZE);
  });

  it('sends the next page number to the API when Sljedeća is clicked', async () => {
    renderPage();
    await screen.findAllByText('order.void.0');

    fireEvent.click(screen.getByLabelText('Sljedeća stranica'));

    await waitFor(() => expect(lastCall()[2].page).toBe(2));
    expect((await screen.findAllByText('order.void.25')).length).toBe(2);
  });

  it('sends the search term to the server as `q` and resets to page 1', async () => {
    renderPage();
    await screen.findAllByText('order.void.0');

    fireEvent.click(screen.getByLabelText('Sljedeća stranica'));
    await waitFor(() => expect(lastCall()[2].page).toBe(2));

    fireEvent.change(screen.getByPlaceholderText('Pretraži audit log...'), {
      target: { value: 'order.void' },
    });

    await waitFor(() => {
      const [, q, params] = lastCall();
      expect(q).toBe('order.void');
      expect(params.page).toBe(1);
    });
  });

  it('shows an honest empty state instead of invented rows when the trail is empty', async () => {
    mockListAudit.mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 25, totalPages: 1 });
    renderPage();

    expect(await screen.findByText('Nema audit zapisa')).toBeInTheDocument();
    expect(screen.getByText(/Ukupno: 0/)).toBeInTheDocument();
  });

  it('renders "—" for fields the audit row genuinely has no value for', async () => {
    mockListAudit.mockResolvedValue({
      data: [
        {
          id: 'aud-x',
          actorId: null,
          actorType: 'SYSTEM',
          actorName: null,
          tenantId: null,
          tenantName: null,
          locationId: null,
          action: 'subscription.expire',
          entityType: null,
          entityId: null,
          reason: null,
          ip: null,
          createdAt: '2026-07-02T10:00:00Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    });
    renderPage();

    await screen.findAllByText('subscription.expire');
    // actor, tenant, entity, reason and ip all have nothing to show.
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4);
  });
});
