import { NotFoundException } from '@nestjs/common';
import { decodeCrashReportCursor, encodeCrashReportCursor } from '@pos/contracts';
import { CentralCrashReportService } from './central-crash-report.service';
import { chain } from './test-helpers';

describe('CentralCrashReportService', () => {
  let db: any;
  let service: CentralCrashReportService;

  const crashRow = {
    id: 'crash-1',
    app: 'pos-web',
    appVersion: '1.6.0',
    fingerprint: 'a1b2c3d4',
    reportCount: 3,

    firstErrorName: 'TypeError',
    firstErrorMessage: 'Order 4821 not found',
    firstStack: 'TypeError: x is not a function\n  at Till (Till.tsx:10)',
    firstComponentStack: '\n    at Till',
    firstRoute: '/orders/:id',
    firstUserAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    firstViewport: { width: 1024, height: 768 },
    firstOnline: true,
    firstOccurredAt: new Date('2026-08-01T09:00:00.000Z'),

    lastErrorName: 'TypeError',
    lastErrorMessage: 'Order 9137 not found',
    lastStack: 'TypeError: x is not a function\n  at Till (Till.tsx:11)',
    lastComponentStack: '\n    at Till (v2)',
    lastRoute: '/orders/:id',
    lastUserAgent: 'Mozilla/5.0 (X11; Linux x86_64) v2',
    lastViewport: { width: 1280, height: 800 },
    lastOnline: false,
    lastOccurredAt: new Date('2026-08-24T10:00:00.000Z'),

    firstSeenAt: new Date('2026-08-01T09:00:01.000Z'),
    lastSeenAt: new Date('2026-08-24T10:00:01.000Z'),
    firstReportedAt: new Date('2026-08-01T09:00:05.000Z'),
    lastReportedAt: new Date('2026-08-24T10:00:05.000Z'),
    createdAt: new Date('2026-08-01T09:00:05.000Z'),
  };

  beforeEach(() => {
    db = { select: jest.fn() };
    service = new CentralCrashReportService(db);
  });

  describe('list', () => {
    it('maps a row to the { items, pagination } envelope with the latest-received message', async () => {
      db.select.mockReturnValueOnce(chain([crashRow]));

      const result = await service.list({});

      expect(Object.keys(result).sort()).toEqual(['items', 'pagination']);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toEqual({
        id: 'crash-1',
        app: 'pos-web',
        appVersion: '1.6.0',
        message: 'Order 9137 not found', // latest-received, not first-received
        reportCount: 3,
        firstSeenAt: '2026-08-01T09:00:01.000Z',
        lastSeenAt: '2026-08-24T10:00:01.000Z',
        firstReportedAt: '2026-08-01T09:00:05.000Z',
        lastReportedAt: '2026-08-24T10:00:05.000Z',
      });
    });

    it('reports has_more: false and no next_cursor when the page is not full', async () => {
      db.select.mockReturnValueOnce(chain([crashRow]));

      const result = await service.list({ limit: 20 });

      expect(result.pagination.has_more).toBe(false);
      expect(result.pagination.next_cursor).toBeUndefined();
    });

    it('reports has_more: true and a decodable next_cursor when an extra row comes back', async () => {
      // Service asks for limit+1 to detect a next page without a separate COUNT.
      const second = { ...crashRow, id: 'crash-2' };
      db.select.mockReturnValueOnce(chain([crashRow, second]));

      const result = await service.list({ limit: 1 });

      expect(result.items).toHaveLength(1);
      expect(result.pagination.has_more).toBe(true);
      expect(result.pagination.next_cursor).toBeDefined();

      const decoded = decodeCrashReportCursor(result.pagination.next_cursor!);
      expect(decoded).toEqual({
        lastReportedAt: '2026-08-24T10:00:05.000Z',
        id: 'crash-1',
      });
    });

    it('does not throw when given a cursor from a previous page (round-trips through the real codec)', async () => {
      db.select.mockReturnValueOnce(chain([crashRow]));
      const cursor = encodeCrashReportCursor({
        lastReportedAt: '2026-08-20T00:00:00.000Z',
        id: 'crash-0',
      });

      const result = await service.list({ cursor });
      expect(result.items).toHaveLength(1);
    });

    it('does not throw and simply ignores an undecodable cursor rather than 500ing', async () => {
      db.select.mockReturnValueOnce(chain([crashRow]));

      const result = await service.list({ cursor: 'not-a-real-cursor' });
      expect(result.items).toHaveLength(1);
    });

    it('returns an empty page honestly when there are no rows', async () => {
      db.select.mockReturnValueOnce(chain([]));

      const result = await service.list({});
      expect(result.items).toEqual([]);
      expect(result.pagination.has_more).toBe(false);
    });
  });

  describe('getById', () => {
    it('throws NotFoundException for an unknown id', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.getById('missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns both samples in full, clearly separated, plus counters/clocks', async () => {
      db.select.mockReturnValueOnce(chain([crashRow]));

      const result = await service.getById('crash-1');

      expect(result).toEqual({
        id: 'crash-1',
        app: 'pos-web',
        appVersion: '1.6.0',
        fingerprint: 'a1b2c3d4',
        reportCount: 3,
        firstSeenAt: '2026-08-01T09:00:01.000Z',
        lastSeenAt: '2026-08-24T10:00:01.000Z',
        firstReportedAt: '2026-08-01T09:00:05.000Z',
        lastReportedAt: '2026-08-24T10:00:05.000Z',
        createdAt: '2026-08-01T09:00:05.000Z',
        firstReceived: {
          errorName: 'TypeError',
          errorMessage: 'Order 4821 not found',
          stack: 'TypeError: x is not a function\n  at Till (Till.tsx:10)',
          componentStack: '\n    at Till',
          route: '/orders/:id',
          userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
          viewport: { width: 1024, height: 768 },
          online: true,
          occurredAt: '2026-08-01T09:00:00.000Z',
        },
        lastReceived: {
          errorName: 'TypeError',
          errorMessage: 'Order 9137 not found',
          stack: 'TypeError: x is not a function\n  at Till (Till.tsx:11)',
          componentStack: '\n    at Till (v2)',
          route: '/orders/:id',
          userAgent: 'Mozilla/5.0 (X11; Linux x86_64) v2',
          viewport: { width: 1280, height: 800 },
          online: false,
          occurredAt: '2026-08-24T10:00:00.000Z',
        },
      });
    });

    it('nulls out optional sample fields rather than leaking undefined', async () => {
      const sparse = {
        ...crashRow,
        firstStack: null,
        firstComponentStack: null,
        firstUserAgent: null,
        firstViewport: null,
        firstOnline: null,
      };
      db.select.mockReturnValueOnce(chain([sparse]));

      const result = await service.getById('crash-1');
      expect(result.firstReceived.stack).toBeNull();
      expect(result.firstReceived.componentStack).toBeNull();
      expect(result.firstReceived.userAgent).toBeNull();
      expect(result.firstReceived.viewport).toBeNull();
      expect(result.firstReceived.online).toBeNull();
    });

    it('treats a malformed viewport value defensively as null rather than throwing', async () => {
      const malformed = { ...crashRow, firstViewport: { width: 'not-a-number' } };
      db.select.mockReturnValueOnce(chain([malformed]));

      const result = await service.getById('crash-1');
      expect(result.firstReceived.viewport).toBeNull();
    });
  });
});
