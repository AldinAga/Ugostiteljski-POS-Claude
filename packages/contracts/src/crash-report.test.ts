import { describe, expect, it } from 'vitest';
import {
  CRASH_REPORT_APPS,
  decodeCrashReportCursor,
  encodeCrashReportCursor,
} from './crash-report';
import { createPaginatedResponse, decodeCursor } from './pagination';

describe('CRASH_REPORT_APPS', () => {
  it('matches the five client crash reporters / the cloud-api DB enum', () => {
    // Kept in sync by hand with `crashReportAppEnum` in
    // apps/cloud-api/src/database/schema/index.ts - a drift here means the DTO
    // and the DB enum can silently diverge.
    expect(CRASH_REPORT_APPS).toEqual([
      'pos-web',
      'kds-web',
      'admin-web',
      'central-admin-web',
      'owner-mobile',
    ]);
  });
});

describe('the crash-report cursor codec', () => {
  it('round-trips the composite (last_reported_at, id) position', () => {
    const position = {
      lastReportedAt: '2026-08-24T10:00:00.000Z',
      id: 'a1b2c3d4-e5f6-0000-0000-000000000001',
    };
    const cursor = encodeCrashReportCursor(position);
    expect(decodeCrashReportCursor(cursor)).toEqual(position);
  });

  it('emits URL-safe base64, same as the underlying generic cursor', () => {
    const cursor = encodeCrashReportCursor({
      lastReportedAt: '2026-08-24T10:00:00.000Z',
      id: 'id-1',
    });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encodeURIComponent(cursor)).toBe(cursor);
  });

  it('packs the position under a single synthetic field on the generic cursor', () => {
    // Documents the wire mechanism: a crash-report cursor IS a generic
    // pagination.ts cursor, just with the composite key packed into `value`.
    const cursor = encodeCrashReportCursor({
      lastReportedAt: '2026-08-24T10:00:00.000Z',
      id: 'id-1',
    });
    expect(decodeCursor(cursor)).toEqual({
      field: 'last_reported_at,id',
      value: '2026-08-24T10:00:00.000Z|id-1',
      direction: 'forward',
    });
  });

  it('returns null for a cursor that is not one of ours', () => {
    expect(decodeCrashReportCursor('')).toBeNull();
    expect(decodeCrashReportCursor('not-a-cursor')).toBeNull();
    expect(decodeCrashReportCursor('!!!!!!')).toBeNull();
  });

  it('returns null for a well-formed generic cursor from a different resource', () => {
    // e.g. a `field: 'id'` cursor from some other list endpoint that happens
    // to decode successfully at the generic-codec level.
    const foreignCursor = encodeCrashReportCursorLike({
      field: 'id',
      value: 42,
      direction: 'forward',
    });
    expect(decodeCrashReportCursor(foreignCursor)).toBeNull();
  });

  it('returns null when the packed value has no separator', () => {
    const foreignCursor = encodeCrashReportCursorLike({
      field: 'last_reported_at,id',
      value: 'no-separator-here',
      direction: 'forward',
    });
    expect(decodeCrashReportCursor(foreignCursor)).toBeNull();
  });

  it('returns null when the id half is empty', () => {
    const foreignCursor = encodeCrashReportCursorLike({
      field: 'last_reported_at,id',
      value: '2026-08-24T10:00:00.000Z|',
      direction: 'forward',
    });
    expect(decodeCrashReportCursor(foreignCursor)).toBeNull();
  });
});

describe('CrashReportListResponse shape', () => {
  it('is the generic { items, pagination } envelope - not a bespoke shape', () => {
    const response = createPaginatedResponse(
      [
        {
          id: 'row-1',
          app: 'pos-web',
          appVersion: '1.0.0',
          message: 'Order 4821 not found',
          reportCount: 3,
          firstSeenAt: '2026-08-01T00:00:00.000Z',
          lastSeenAt: '2026-08-24T10:00:00.000Z',
          firstReportedAt: '2026-08-01T00:00:05.000Z',
          lastReportedAt: '2026-08-24T10:00:05.000Z',
        },
      ],
      { hasMore: false }
    );
    expect(Object.keys(response).sort()).toEqual(['items', 'pagination']);
    expect(response.items[0].message).toBe('Order 4821 not found');
  });
});

// Local helper mirroring encodeCursor's exact shape, used only to build
// cursors this module's own encoder would never produce (a different field,
// or a malformed packed value) so the decoder's rejection branches are
// actually exercised.
function encodeCrashReportCursorLike(data: {
  field: string;
  value: string | number;
  direction: 'forward' | 'backward';
}): string {
  return Buffer.from(JSON.stringify(data), 'utf-8').toString('base64url');
}
