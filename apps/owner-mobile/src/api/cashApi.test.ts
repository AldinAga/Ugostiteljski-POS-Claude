import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('./client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import {
  cashApi,
  lastNDays,
  mergeSessions,
  varianceTone,
  type ClosedCashSession,
  type OpenCashSession,
} from './cashApi';

beforeEach(() => get.mockReset());

describe('varianceTone', () => {
  it('negative is a shortage, positive an overage, zero exact, null unknown', () => {
    expect(varianceTone(-500)).toBe('short');
    expect(varianceTone(200)).toBe('over');
    expect(varianceTone(0)).toBe('exact');
    expect(varianceTone(null)).toBe('unknown');
  });
});

describe('mergeSessions', () => {
  const open = (over: Partial<OpenCashSession>): OpenCashSession => ({
    id: 'o',
    locationId: 'a',
    status: 'open',
    openedAt: '2026-09-28T08:00:00Z',
    closedAt: null,
    ...over,
  });
  const closed = (over: Partial<ClosedCashSession>): ClosedCashSession => ({
    sessionId: 'c',
    locationId: 'a',
    status: 'closed',
    closedAt: '2026-09-27T20:00:00Z',
    ...over,
  });

  it('lists open sessions first, then closed by closedAt desc', () => {
    const out = mergeSessions(
      [open({ id: 'o1' })],
      [
        closed({ sessionId: 'c1', closedAt: '2026-09-27T20:00:00Z' }),
        closed({ sessionId: 'c2', locationId: 'b', closedAt: '2026-09-28T01:00:00Z' }),
      ]
    );
    expect(out.map((r) => r.id)).toEqual(['o1', 'c2', 'c1']);
  });

  it('keeps variance as integer minor units even if the driver returns strings', () => {
    const [row] = mergeSessions(
      [],
      [closed({ varianceMinor: '-1500' as unknown as number, expectedCashMinor: null })]
    );
    expect(row.varianceMinor).toBe(-1500);
    expect(row.expectedCashMinor).toBeNull();
  });
});

describe('lastNDays', () => {
  it('returns an inclusive YYYY-MM-DD range ending today (local)', () => {
    expect(lastNDays(7, new Date(2026, 8, 28, 12))).toEqual({
      from: '2026-09-22',
      to: '2026-09-28',
    });
  });
});

describe('cashApi', () => {
  it('lists open sessions from the payments paginate envelope (items)', async () => {
    get.mockResolvedValueOnce({
      items: [{ id: 's1', status: 'open', openedAt: 'x', closedAt: null }],
    });
    const rows = await cashApi.listOpen('loc-1');
    expect(get).toHaveBeenCalledWith('/payments/cash-sessions', {
      params: { locationId: 'loc-1', status: 'open', pageSize: 50 },
    });
    expect(rows[0]).toMatchObject({ id: 's1', locationId: 'loc-1' });
  });

  it('lists closed sessions from /analytics/cash/sessions rows', async () => {
    get.mockResolvedValueOnce({ rows: [{ sessionId: 'c1', status: 'closed', closedAt: 'y' }] });
    const rows = await cashApi.listClosed('loc-1', '2026-09-22', '2026-09-28');
    expect(get).toHaveBeenCalledWith('/analytics/cash/sessions', {
      params: { locationId: 'loc-1', from: '2026-09-22', to: '2026-09-28' },
    });
    expect(rows[0]).toMatchObject({ sessionId: 'c1', locationId: 'loc-1' });
  });
});
