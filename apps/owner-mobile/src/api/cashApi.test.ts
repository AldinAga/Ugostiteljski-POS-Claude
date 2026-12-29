import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('./client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import {
  cashApi,
  lastNDays,
  mergeSessions,
  summaryLines,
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

describe('summaryLines', () => {
  it('lists cash sales, expected cash and card totals with a terminal-comparison hint', () => {
    const lines = summaryLines({
      expectedCashMinor: 150000,
      cashSalesMinor: 100000,
      cardSalesMinor: 123400,
      cardPaymentCount: 1,
    });
    expect(lines.map((l) => [l.label, l.value])).toEqual([
      ['Gotovina (prodaja)', '1.000,00 RSD'],
      ['Očekivana gotovina', '1.500,00 RSD'],
      ['Kartice (uporedi sa izveštajem terminala)', '1.234,00 RSD'],
    ]);
    expect(lines[2].hint).toBe('1 kartična naplata');
  });

  it('lists expected cash for a closed session too (the server no longer adds the close count)', () => {
    // Closed shift from the Docker proof: float + sales = 20.000,00 expected,
    // counted 19.850,00. The server now returns 2000000, not 2000000 + 1985000.
    const lines = summaryLines({
      expectedCashMinor: 2000000,
      cashSalesMinor: 0,
      cardSalesMinor: 0,
      cardPaymentCount: 0,
    });
    expect(lines.map((l) => [l.key, l.value])).toEqual([
      ['cash', '0,00 RSD'],
      ['expected', '20.000,00 RSD'],
      ['card', '0,00 RSD'],
    ]);
  });

  it('pluralises the card payment count the Serbian way', () => {
    const hint = (n: number) =>
      summaryLines({
        expectedCashMinor: 0,
        cashSalesMinor: 0,
        cardSalesMinor: 0,
        cardPaymentCount: n,
      })[2].hint;
    expect(hint(0)).toBe('0 kartičnih naplata');
    expect(hint(2)).toBe('2 kartične naplate');
    expect(hint(5)).toBe('5 kartičnih naplata');
    expect(hint(21)).toBe('21 kartična naplata');
    expect(hint(12)).toBe('12 kartičnih naplata');
  });
});

describe('lastNDays', () => {
  it('returns an inclusive YYYY-MM-DD range ending today (local)', () => {
    expect(lastNDays(7, new Date('2026-09-28T12:00:00.000+02:00'))).toEqual({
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

  it('calls GET /payments/cash-sessions/:id/summary and keeps the minor-unit shape', async () => {
    get.mockResolvedValueOnce({
      expectedCashMinor: 150000,
      cashSalesMinor: 100000,
      cardSalesMinor: 250000,
      cardPaymentCount: 7,
    });
    const summary = await cashApi.getCashSessionSummary('sess-1');
    expect(get).toHaveBeenCalledWith('/payments/cash-sessions/sess-1/summary');
    expect(summary).toEqual({
      expectedCashMinor: 150000,
      cashSalesMinor: 100000,
      cardSalesMinor: 250000,
      cardPaymentCount: 7,
    });
  });

  it('coerces bigint-as-string totals to integers', async () => {
    get.mockResolvedValueOnce({
      expectedCashMinor: '150000',
      cashSalesMinor: '100000',
      cardSalesMinor: '250000',
      cardPaymentCount: '7',
    });
    const summary = await cashApi.getCashSessionSummary('sess-1');
    expect(summary.cardSalesMinor).toBe(250000);
    expect(summary.cardPaymentCount).toBe(7);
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
