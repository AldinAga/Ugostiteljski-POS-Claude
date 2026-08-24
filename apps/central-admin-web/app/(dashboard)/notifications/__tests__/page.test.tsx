import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * There is no `GET /central/notifications` in apps/cloud-api. This screen is therefore
 * demo-fixture-only, and the one thing it MUST do is say so — an operator must not be
 * able to mistake these rows for live platform data. These tests are the guard on that
 * promise: if someone reconnects the page to a "real" feed without building the
 * endpoint, or quietly drops the banner, they fail.
 */

const mockListNotifications = vi.fn();

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client');
  return {
    ...actual,
    centralApiClient: {
      listNotifications: (...args: unknown[]) => mockListNotifications(...args),
    },
  };
});

import { NOTIFICATIONS_BACKEND_AVAILABLE } from '@/api/client';
import NotificationsPage from '../page';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NotificationsPage />
    </QueryClientProvider>
  );
}

describe('NotificationsPage (mock-only surface)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListNotifications.mockResolvedValue({
      data: [
        {
          id: 'ntf-1',
          tenantId: 'ten_001',
          tenantName: 'Kafić Central',
          channel: 'EMAIL',
          type: 'SubscriptionExpiring',
          subject: 'Pretplata istječe',
          status: 'SENT',
          scheduledAt: null,
          sentAt: '2026-07-02T10:00:00Z',
          createdAt: '2026-07-02T10:00:00Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    });
  });

  it('declares that no real notifications backend exists', () => {
    expect(NOTIFICATIONS_BACKEND_AVAILABLE).toBe(false);
  });

  it('shows an unmistakable banner saying the data is not real platform data', async () => {
    renderPage();

    const banner = await screen.findByTestId('notifications-unavailable-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.textContent).toMatch(/DEMO PODACI/);
    expect(banner.textContent).toMatch(/GET \/central\/notifications/);
  });

  it('marks the page title itself as MOCK', async () => {
    renderPage();
    expect(await screen.findByText('MOCK')).toBeInTheDocument();
  });

  it('labels every rendered row as mock rather than presenting it as a real delivery', async () => {
    renderPage();

    await screen.findByText('SubscriptionExpiring');
    expect(screen.getAllByText('mock')).toHaveLength(1);
  });

  it('tells the operator the view has no backend when there are no rows', async () => {
    mockListNotifications.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      pageSize: 0,
      totalPages: 1,
    });
    renderPage();

    expect(
      await screen.findByText('Nema obavijesti — ovaj pregled nema backend endpoint.')
    ).toBeInTheDocument();
    expect(screen.getByTestId('notifications-unavailable-banner')).toBeInTheDocument();
  });
});
