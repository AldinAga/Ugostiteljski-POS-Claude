import type {
  CrashReportDetail,
  CrashReportListItem,
  CrashReportListResponse,
  CrashReportSample,
} from '@pos/contracts';
import { ApiError } from '@/lib/api-error';

/**
 * Mock-mode fixtures for `/central/crash-reports`, kept in their own file
 * (rather than folded into `mock-data.ts`) because the shape here is the
 * `@pos/contracts` keyset envelope (`{ items, pagination }`), not this app's
 * offset `PaginatedResponse<T>` — mixing the two in one file invites copying
 * the wrong one.
 *
 * Every string below is deliberately the kind of thing a real crash payload
 * would carry (stack traces, a `route` with a raw id) so the detail view's
 * "render as plain text, never interpolate" behaviour is exercised even in
 * mock mode.
 */

function sample(overrides: Partial<CrashReportSample>): CrashReportSample {
  return {
    errorName: 'TypeError',
    errorMessage: "Cannot read properties of undefined (reading 'total')",
    stack:
      "TypeError: Cannot read properties of undefined (reading 'total')\n" +
      '    at OrderSummary (webpack-internal:///./src/components/OrderSummary.tsx:42:18)\n' +
      '    at renderWithHooks (react-dom.development.js:16305:18)\n' +
      '    at updateFunctionComponent (react-dom.development.js:19588:20)',
    componentStack: '\n    at OrderSummary\n    at CheckoutPanel\n    at OrderScreen\n    at App',
    route: '/orders/:id',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36',
    viewport: { width: 1366, height: 768 },
    online: true,
    occurredAt: '2026-09-01T08:12:00Z',
    ...overrides,
  };
}

const CRASH_ROWS: Array<{ listItem: CrashReportListItem; detail: CrashReportDetail }> = [
  {
    listItem: {
      id: 'crash_001',
      app: 'pos-web',
      appVersion: '2.14.0',
      message: "Cannot read properties of undefined (reading 'total')",
      reportCount: 37,
      firstSeenAt: '2026-08-28T07:03:00Z',
      lastSeenAt: '2026-09-02T19:41:00Z',
      firstReportedAt: '2026-08-28T07:03:05Z',
      lastReportedAt: '2026-09-02T19:41:03Z',
    },
    detail: {
      id: 'crash_001',
      app: 'pos-web',
      appVersion: '2.14.0',
      fingerprint: 'a1b2c3d4e5f60718',
      reportCount: 37,
      firstSeenAt: '2026-08-28T07:03:00Z',
      lastSeenAt: '2026-09-02T19:41:00Z',
      firstReportedAt: '2026-08-28T07:03:05Z',
      lastReportedAt: '2026-09-02T19:41:03Z',
      createdAt: '2026-08-28T07:03:05Z',
      firstReceived: sample({ occurredAt: '2026-08-28T07:03:00Z' }),
      lastReceived: sample({ occurredAt: '2026-09-02T19:41:00Z', online: false }),
    },
  },
  {
    listItem: {
      id: 'crash_002',
      app: 'kds-web',
      appVersion: '1.9.2',
      message: 'WebSocket connection failed: token missing',
      reportCount: 4,
      firstSeenAt: '2026-09-02T10:00:00Z',
      lastSeenAt: '2026-09-02T10:22:00Z',
      firstReportedAt: '2026-09-02T10:00:04Z',
      lastReportedAt: '2026-09-02T10:22:01Z',
    },
    detail: {
      id: 'crash_002',
      app: 'kds-web',
      appVersion: '1.9.2',
      fingerprint: 'b2c3d4e5f6071829',
      reportCount: 4,
      firstSeenAt: '2026-09-02T10:00:00Z',
      lastSeenAt: '2026-09-02T10:22:00Z',
      firstReportedAt: '2026-09-02T10:00:04Z',
      lastReportedAt: '2026-09-02T10:22:01Z',
      createdAt: '2026-09-02T10:00:04Z',
      firstReceived: sample({
        errorName: 'Error',
        errorMessage: 'WebSocket connection failed: token missing',
        stack:
          'Error: WebSocket connection failed: token missing\n' +
          '    at connect (webpack-internal:///./src/kds/socket.ts:31:11)',
        componentStack: null,
        route: '/kitchen/display',
        occurredAt: '2026-09-02T10:00:00Z',
      }),
      lastReceived: sample({
        errorName: 'Error',
        errorMessage: 'WebSocket connection failed: token missing',
        stack:
          'Error: WebSocket connection failed: token missing\n' +
          '    at connect (webpack-internal:///./src/kds/socket.ts:31:11)',
        componentStack: null,
        route: '/kitchen/display',
        occurredAt: '2026-09-02T10:22:00Z',
      }),
    },
  },
  {
    listItem: {
      id: 'crash_003',
      app: 'admin-web',
      appVersion: '3.2.1',
      message: 'Network request failed',
      reportCount: 1,
      firstSeenAt: '2026-08-15T14:55:00Z',
      lastSeenAt: '2026-08-15T14:55:00Z',
      firstReportedAt: '2026-08-15T14:55:02Z',
      lastReportedAt: '2026-08-15T14:55:02Z',
    },
    detail: {
      id: 'crash_003',
      app: 'admin-web',
      appVersion: '3.2.1',
      fingerprint: 'c3d4e5f607182930',
      reportCount: 1,
      firstSeenAt: '2026-08-15T14:55:00Z',
      lastSeenAt: '2026-08-15T14:55:00Z',
      firstReportedAt: '2026-08-15T14:55:02Z',
      lastReportedAt: '2026-08-15T14:55:02Z',
      createdAt: '2026-08-15T14:55:02Z',
      firstReceived: sample({
        errorName: 'TypeError',
        errorMessage: 'Network request failed',
        stack: null,
        componentStack: null,
        route: '/reports/:id/export',
        userAgent: null,
        viewport: null,
        online: false,
        occurredAt: '2026-08-15T14:55:00Z',
      }),
      lastReceived: sample({
        errorName: 'TypeError',
        errorMessage: 'Network request failed',
        stack: null,
        componentStack: null,
        route: '/reports/:id/export',
        userAgent: null,
        viewport: null,
        online: false,
        occurredAt: '2026-08-15T14:55:00Z',
      }),
    },
  },
];

const MOCK_LIMIT_DEFAULT = 20;

/**
 * Mimics the real service's `limit`/`cursor` slicing closely enough for the UI to
 * exercise "load more" in mock mode, without reimplementing the real keyset codec
 * (`encodeCrashReportCursor`/`decodeCrashReportCursor`) — an opaque numeric-offset
 * string is enough here since nothing decodes a mock cursor against a real table.
 */
export function mockListCrashReports(params: {
  app?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}): CrashReportListResponse {
  let rows = CRASH_ROWS.map((r) => r.listItem);
  if (params.app) rows = rows.filter((r) => r.app === params.app);
  if (params.from) rows = rows.filter((r) => r.lastReportedAt >= params.from!);
  if (params.to) rows = rows.filter((r) => r.lastReportedAt <= params.to!);

  const limit = params.limit ?? MOCK_LIMIT_DEFAULT;
  const offset = params.cursor ? Number.parseInt(params.cursor, 10) || 0 : 0;
  const page = rows.slice(offset, offset + limit);
  const hasMore = offset + limit < rows.length;

  return {
    items: page,
    pagination: {
      has_more: hasMore,
      next_cursor: hasMore ? String(offset + limit) : undefined,
    },
  };
}

export function mockGetCrashReport(id: string): CrashReportDetail {
  const row = CRASH_ROWS.find((r) => r.detail.id === id);
  // Matches the real route's 404 (NotFoundException) so the detail page's
  // error handling behaves identically in mock and real mode.
  if (!row) throw new ApiError(`Crash report ${id} not found`, 404, `/crash-reports/${id}`);
  return row.detail;
}
