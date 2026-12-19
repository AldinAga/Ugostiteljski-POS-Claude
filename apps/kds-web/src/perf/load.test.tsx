import { Profiler, type ProfilerOnRenderCallback } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { BoardItem, BoardOrder, ExpoOrder } from '@/types/kds';

// Load measurement for the two busiest screens: 200 active tickets (500 items) on one station and
// on Expo. Nothing here changes behaviour; it records how much render work a poll, a WebSocket
// board:sync and a bump cause, and fails if that work grows beyond what it costs today.
//
// Render work is counted through formatElapsedClock: ItemRow, OrderCard and ExpoCard each call it
// exactly once per render, so its call count is the number of card/row renders. Date is frozen so
// the 1 s clock tick is not part of what is measured.
vi.mock('@/api/endpoints', () => ({
  expoApi: { get: vi.fn() },
  boardApi: { get: vi.fn(), bump: vi.fn(), recall: vi.fn() },
}));
vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({ send: vi.fn() }) }));
vi.mock('@/utils/format', async (orig) => {
  const actual = await orig<typeof import('@/utils/format')>();
  return { ...actual, formatElapsedClock: vi.fn(actual.formatElapsedClock) };
});

import { Station } from '@/routes/Station';
import { Expo } from '@/routes/Expo';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { expoApi } from '@/api/endpoints';
import { formatElapsedClock } from '@/utils/format';

const renders = vi.mocked(formatElapsedClock);
const ORDERS = 200;
// Every second ticket has 3 items, the others 2 -> 500 items.
const ITEMS = (ORDERS / 2) * 3 + (ORDERS / 2) * 2;
const TOTAL_RENDERS = ORDERS + ITEMS; // one call per card plus one per item row
const station = { id: 'st-1', code: 'GRILL', name: 'Gril' };

const item = (o: number, i: number): BoardItem => ({
  id: `it-${o}-${i}`,
  productName: `Jelo ${i}`,
  variantName: null,
  quantity: 1,
  status: 'preparing',
  kitchenStation: null,
  note: null,
  seatNumber: null,
  course: null,
  displayOrder: i,
  sentAt: null,
  elapsedSeconds: 120,
  slaState: 'ok',
  modifiers: [],
});

const boardOrders = (): BoardOrder[] =>
  Array.from({ length: ORDERS }, (_, o) => ({
    orderId: `o-${o}`,
    orderNumber: String(o),
    status: 'in_progress',
    type: 'dine_in',
    guestCount: 2,
    tableId: null,
    tableName: `Sto ${o}`,
    areaName: null,
    note: null,
    openedAt: '2026-12-14T10:00:00Z',
    elapsedSeconds: 120,
    slaState: 'ok',
    items: Array.from({ length: o % 2 === 0 ? 3 : 2 }, (_, i) => item(o, i)),
    readyItems: [],
  }));

const expoOrders = (): ExpoOrder[] =>
  Array.from({ length: ORDERS }, (_, o) => ({
    orderId: `e-${o}`,
    orderNumber: o,
    status: 'open',
    tableId: null,
    tableName: `Sto ${o}`,
    areaName: null,
    stations: [
      {
        stationId: 's1',
        stationCode: 'GRILL',
        stationName: 'Gril',
        status: 'preparing',
        ticketCount: 1,
        oldestQueuedAt: '2026-12-14T10:00:00Z',
        readyAt: null,
      },
    ],
    overallState: 'IN_PROGRESS',
    allReady: false,
    oldestQueuedAt: '2026-12-14T10:00:00Z',
    allReadyAt: null,
  }));

let commits = 0;
let commitMs = 0;
const onRender: ProfilerOnRenderCallback = (_id, _phase, actual) => {
  commits += 1;
  commitMs += actual;
};
const resetCounters = () => {
  renders.mockClear();
  commits = 0;
  commitMs = 0;
};
const report = (label: string, ms: number) =>
  console.log(
    `[kds-load] ${label}: card/row renders=${renders.mock.calls.length} commits=${commits} reactMs=${commitMs.toFixed(1)} wallMs=${ms.toFixed(1)}`
  );

const emitWs = (type: string, payload: unknown) =>
  window.dispatchEvent(new CustomEvent('kds:ws-message', { detail: { type, payload } }));

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  vi.setSystemTime(new Date('2026-12-14T10:02:00Z'));
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
  vi.mocked(expoApi.get).mockReset();
});
afterEach(() => {
  cleanup();
  useKDSStore.getState().clearStation();
  vi.useRealTimers();
});

// The guards here are the render and commit counts. Wall time is only reported, so the 5 s default
// must not fail a test when the shared CI runner is busy (it did on run 50516583906, 2 of 5 timed out
// while every count assertion held locally).
describe('Station under load (200 tickets, 500 items)', { timeout: 30_000 }, () => {
  const mount = async () => {
    const { boardApi } = await import('@/api/endpoints');
    vi.mocked(boardApi.get).mockResolvedValue({ station, orders: boardOrders() });
    useKDSStore.setState({ stationId: 'st-1', locationId: 'loc-1', orders: [] });
    // Real useBoardSync: the WebSocket message path below goes through its kds:ws-message listener.
    const t = performance.now();
    render(
      <Profiler id="station" onRender={onRender}>
        <MemoryRouter initialEntries={['/station/st-1']}>
          <Routes>
            <Route path="/station/:stationId" element={<Station />} />
          </Routes>
        </MemoryRouter>
      </Profiler>
    );
    await act(async () => {});
    return performance.now() - t;
  };

  it('first paint renders every ticket once', async () => {
    resetCounters();
    const ms = await mount();
    report('station first paint', ms);
    expect(document.querySelectorAll('article')).toHaveLength(ORDERS);
    expect(screen.getAllByRole('button', { name: /stavku/i }).length).toBeGreaterThanOrEqual(ITEMS);
  });

  it('a WebSocket board:sync of the same 200 tickets costs at most one render per card and row', async () => {
    await mount();
    resetCounters();
    const t = performance.now();
    act(() => emitWs('board:sync', { station, orders: boardOrders() }));
    report('station ws board:sync (unchanged)', performance.now() - t);
    expect(renders.mock.calls.length).toBeLessThanOrEqual(TOTAL_RENDERS);
  });

  it('20 consecutive board:sync pushes stay linear in tickets', async () => {
    await mount();
    resetCounters();
    const t = performance.now();
    for (let n = 0; n < 20; n++) {
      act(() => emitWs('board:sync', { station, orders: boardOrders() }));
    }
    report('station 20x ws board:sync', performance.now() - t);
    expect(renders.mock.calls.length).toBeLessThanOrEqual(20 * TOTAL_RENDERS);
    expect(commits).toBeLessThanOrEqual(20);
  });

  it('a bump flag on one item costs at most one render per item row', async () => {
    await mount();
    resetCounters();
    const t = performance.now();
    act(() => useKDSStore.setState({ bumpingIds: ['it-3-0'] }));
    report('station bumpingIds change', performance.now() - t);
    expect(renders.mock.calls.length).toBeLessThanOrEqual(ITEMS);
  });
});

describe('Expo under load (200 tickets)', () => {
  it('a poll of the same 200 tickets costs at most one render per card', async () => {
    const get = vi.mocked(expoApi.get);
    get.mockImplementation(async () => ({ orders: expoOrders() }));
    const t0 = performance.now();
    render(
      <Profiler id="expo" onRender={onRender}>
        <MemoryRouter>
          <Expo />
        </MemoryRouter>
      </Profiler>
    );
    await act(async () => {});
    resetCounters();
    report('expo first paint (counters reset after)', performance.now() - t0);
    expect(document.querySelectorAll('article')).toHaveLength(ORDERS);

    const t = performance.now();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    report('expo poll (unchanged)', performance.now() - t);
    expect(get.mock.calls.length).toBeGreaterThan(1);
    expect(renders.mock.calls.length).toBeLessThanOrEqual(ORDERS);
  });
});
