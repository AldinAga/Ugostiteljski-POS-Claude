import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ApiError } from '@/lib/api-error';
import type { CrashReportDetail } from '@pos/contracts';

/**
 * Detail view covers both samples in full and must label which is which
 * (PLAN.md B5/R2) — and since every field here comes from an anonymous,
 * unauthenticated payload, these tests also assert the stack/route/user-agent
 * strings are rendered as inert text, not injected as markup.
 */

const mockGetCrashReport = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    getCrashReport: (...args: unknown[]) => mockGetCrashReport(...args),
  },
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'crash_1' }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import CrashReportDetailPage from '../page';

const XSS_STACK = '<img src=x onerror="alert(1)">\n    at evil.js:1:1';

function detail(overrides: Partial<CrashReportDetail> = {}): CrashReportDetail {
  return {
    id: 'crash_1',
    app: 'pos-web',
    appVersion: '1.0.0',
    fingerprint: 'abc123',
    reportCount: 5,
    firstSeenAt: '2026-08-01T00:00:00Z',
    lastSeenAt: '2026-08-02T00:00:00Z',
    firstReportedAt: '2026-08-01T00:00:01Z',
    lastReportedAt: '2026-08-02T00:00:01Z',
    createdAt: '2026-08-01T00:00:01Z',
    firstReceived: {
      errorName: 'TypeError',
      errorMessage: 'First message',
      stack: 'TypeError: first\n    at a.js:1:1',
      componentStack: null,
      route: '/orders/:id',
      userAgent: 'UA/1.0',
      viewport: { width: 1024, height: 768 },
      online: true,
      occurredAt: '2026-08-01T00:00:00Z',
    },
    lastReceived: {
      errorName: 'TypeError',
      errorMessage: XSS_STACK,
      stack: XSS_STACK,
      componentStack: null,
      route: '/orders/:id',
      userAgent: 'UA/1.0',
      viewport: null,
      online: false,
      occurredAt: '2026-08-02T00:00:00Z',
    },
    ...overrides,
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CrashReportDetailPage />
    </QueryClientProvider>
  );
}

describe('CrashReportDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('labels both samples by which is first-received vs latest-received', async () => {
    mockGetCrashReport.mockResolvedValue(detail());
    renderPage();

    expect(await screen.findByText(/Prvi primljeni uzorak/)).toBeInTheDocument();
    expect(screen.getByText(/Poslednji primljeni uzorak/)).toBeInTheDocument();
  });

  it('renders every field of both samples: stack, component stack, route, user agent, viewport, online', async () => {
    mockGetCrashReport.mockResolvedValue(
      detail({
        firstReceived: {
          errorName: 'TypeError',
          errorMessage: 'First message',
          stack: 'TypeError: first\n    at a.js:1:1',
          componentStack: '\n    at Widget\n    at App',
          route: '/orders/:id',
          userAgent: 'UA/1.0',
          viewport: { width: 1024, height: 768 },
          online: true,
          occurredAt: '2026-08-01T00:00:00Z',
        },
      })
    );
    renderPage();

    await screen.findByText('First message');
    expect(
      screen.getByText((_, el) => el?.textContent === 'TypeError: first\n    at a.js:1:1')
    ).toBeInTheDocument();
    expect(screen.getByText(/at Widget/)).toBeInTheDocument();
    expect(screen.getAllByText('/orders/:id').length).toBeGreaterThan(0);
    expect(screen.getAllByText('UA/1.0').length).toBeGreaterThan(0);
    expect(screen.getByText('1024 × 768')).toBeInTheDocument();
    expect(screen.getByText('Da')).toBeInTheDocument();
  });

  it('renders an attacker-controlled stack as inert text, never as markup', async () => {
    mockGetCrashReport.mockResolvedValue(detail());
    renderPage();

    await screen.findByText('First message');
    // The raw string (tags and all) must appear as literal text content — if it were
    // ever injected as markup, this exact string would not be a text node anymore.
    const nodes = screen.getAllByText((_, el) => el?.textContent === XSS_STACK);
    expect(nodes.length).toBeGreaterThan(0);
    expect(document.querySelector('img[onerror]')).toBeNull();
  });

  it('shows an error state, not a blank page, when the id does not exist', async () => {
    mockGetCrashReport.mockRejectedValue(new ApiError('Not Found', 404, '/crash-reports/crash_1'));
    renderPage();

    const box = await screen.findByTestId('crash-report-detail-error');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveAttribute('data-error-kind', 'unimplemented');
  });
});
