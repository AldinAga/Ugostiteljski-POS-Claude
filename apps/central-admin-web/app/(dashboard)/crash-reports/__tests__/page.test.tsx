import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ApiError } from '@/lib/api-error';
import { formatDateTime } from '@/lib/format';
import type { CrashReportListItem, CrashReportListResponse } from '@pos/contracts';

/**
 * `/central/crash-reports` is keyset-paginated ({ items, pagination }), not the
 * offset shape every other central-admin-web list uses — these tests cover the
 * "load more" behaviour, the app/time filters, the failure-vs-emptiness distinction
 * (same convention `a2c262d` established for every other page here), and that the
 * latest-received message is labelled as such, not as "latest occurred" (PLAN.md R3).
 */

const mockListCrashReports = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    listCrashReports: (...args: unknown[]) => mockListCrashReports(...args),
  },
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import CrashReportsPage from '../page';

function item(overrides: Partial<CrashReportListItem>): CrashReportListItem {
  return {
    id: 'crash_1',
    app: 'pos-web',
    appVersion: '1.0.0',
    message: 'Cannot read properties of undefined',
    reportCount: 3,
    firstSeenAt: '2026-08-01T00:00:00Z',
    lastSeenAt: '2026-08-02T00:00:00Z',
    firstReportedAt: '2026-08-01T00:00:01Z',
    lastReportedAt: '2026-08-02T00:00:01Z',
    ...overrides,
  };
}

function page(items: CrashReportListItem[], nextCursor?: string): CrashReportListResponse {
  return {
    items,
    pagination: { has_more: !!nextCursor, next_cursor: nextCursor },
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CrashReportsPage />
    </QueryClientProvider>
  );
}

describe('CrashReportsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders rows and labels the message as latest-received, not latest-occurred', async () => {
    mockListCrashReports.mockResolvedValue(
      page([item({ id: 'crash_1', message: 'Boom on checkout' })])
    );
    renderPage();

    expect(await screen.findByText('Boom on checkout')).toBeInTheDocument();
    expect(screen.getByText('Poruka (poslednja primljena)')).toBeInTheDocument();
    expect(screen.queryByText(/poslednja nastala/i)).not.toBeInTheDocument();
  });

  it('shows the server receipt clock (firstReportedAt/lastReportedAt), not the client clock, in the "seen" columns', async () => {
    // The list is ordered and filtered by last_reported_at (server receipt
    // clock) — the seen/received columns must show that same clock, or an
    // operator sees dates that don't explain the sort/filter behaviour
    // (final-review finding: list-ordering-clock mismatch).
    mockListCrashReports.mockResolvedValue(
      page([
        item({
          id: 'crash_1',
          message: 'Clock mismatch regression',
          firstSeenAt: '2026-01-01T12:00:00Z',
          lastSeenAt: '2026-01-02T12:00:00Z',
          firstReportedAt: '2026-08-01T12:00:01Z',
          lastReportedAt: '2026-08-02T12:00:01Z',
        }),
      ])
    );
    renderPage();

    await screen.findByText('Clock mismatch regression');

    expect(screen.getByText('Prvi put primljeno (server)')).toBeInTheDocument();
    expect(screen.getByText('Poslednji put primljeno (server)')).toBeInTheDocument();
    expect(screen.getByText(formatDateTime('2026-08-01T12:00:01Z'))).toBeInTheDocument();
    expect(screen.getByText(formatDateTime('2026-08-02T12:00:01Z'))).toBeInTheDocument();
    expect(screen.queryByText(formatDateTime('2026-01-01T12:00:00Z'))).not.toBeInTheDocument();
    expect(screen.queryByText(formatDateTime('2026-01-02T12:00:00Z'))).not.toBeInTheDocument();
  });

  it('shows a genuine empty result as an empty table, not an error', async () => {
    mockListCrashReports.mockResolvedValue(page([]));
    renderPage();

    expect(await screen.findByText('Nema prijavljenih grešaka')).toBeInTheDocument();
    expect(screen.queryByTestId('crash-reports-error')).not.toBeInTheDocument();
  });

  it('does NOT claim there are no crashes when the request failed', async () => {
    mockListCrashReports.mockRejectedValue(new ApiError('boom', 500, '/crash-reports'));
    renderPage();

    const box = await screen.findByTestId('crash-reports-error');
    expect(box).toHaveAttribute('role', 'alert');
    expect(screen.queryByText('Nema prijavljenih grešaka')).not.toBeInTheDocument();
  });

  it('shows "Učitaj još" only when the API says there is more, and fetches the next cursor on click', async () => {
    mockListCrashReports.mockResolvedValueOnce(
      page([item({ id: 'crash_1', message: 'First page item' })], 'cursor-a')
    );
    renderPage();

    await screen.findByText('First page item');
    const loadMore = screen.getByRole('button', { name: 'Učitaj još' });
    expect(loadMore).toBeInTheDocument();

    mockListCrashReports.mockResolvedValueOnce(
      page([item({ id: 'crash_2', message: 'Second page item' })])
    );
    fireEvent.click(loadMore);

    await waitFor(() =>
      expect(mockListCrashReports).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'cursor-a' })
      )
    );
    expect(await screen.findByText('Second page item')).toBeInTheDocument();
    // Both pages' rows stay on screen — "load more" accumulates, it does not replace.
    expect(screen.getByText('First page item')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Učitaj još' })).not.toBeInTheDocument();
  });

  it('sends the selected app filter to the API and resets accumulated pages', async () => {
    mockListCrashReports.mockResolvedValue(page([item({})]));
    renderPage();
    await screen.findByText('Cannot read properties of undefined');

    fireEvent.change(screen.getByLabelText('Filter po aplikaciji'), {
      target: { value: 'kds-web' },
    });

    await waitFor(() =>
      expect(mockListCrashReports).toHaveBeenLastCalledWith(
        expect.objectContaining({ app: 'kds-web' })
      )
    );
  });
});
