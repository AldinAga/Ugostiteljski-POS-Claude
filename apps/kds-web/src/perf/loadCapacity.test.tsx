import { Profiler, type ProfilerOnRenderCallback } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { BoardItem, BoardOrder } from '@/types/kds';

// Capacity measurement for the kitchen screen (see docs/analysis/kds-load-measurement.md).
// For board sizes of 100..1500 items it mounts the real Station route, then times a full
// WebSocket board:sync push and a bump flag change. Times are only reported (they depend on the
// machine); what the test asserts are the render and commit counts, which do not.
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
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { boardApi } from '@/api/endpoints';
import { formatElapsedClock } from '@/utils/format';

// formatElapsedClock is called once per OrderCard/ItemRow render -> its call count = renders.
const renders = vi.mocked(formatElapsedClock);
const station = { id: 'st-1', code: 'GRILL', name: 'Gril' };
const SIZES = [100, 300, 700, 1500];
const ITEMS_PER_ORDER = 3;
const PUSHES = 5;
// Per finished item: it arrives (1 push), is started (1 bump) and is finished (1 bump + 1 push).
const PUSHES_PER_ITEM = 2;
const BUMPS_PER_ITEM = 2;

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

const board = (items: number): BoardOrder[] =>
  Array.from({ length: Math.round(items / ITEMS_PER_ORDER) }, (_, o) => ({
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
    items: Array.from({ length: ITEMS_PER_ORDER }, (_, i) => item(o, i)),
    readyItems: [],
  }));

let commits = 0;
const onRender: ProfilerOnRenderCallback = () => {
  commits += 1;
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const emitWs = (type: string, payload: unknown) =>
  window.dispatchEvent(new CustomEvent('kds:ws-message', { detail: { type, payload } }));

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  vi.setSystemTime(new Date('2026-12-14T10:02:00Z'));
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
});
afterEach(() => {
  cleanup();
  useKDSStore.getState().clearStation();
  vi.useRealTimers();
});

describe('Station capacity', { timeout: 120_000 }, () => {
  it.each(SIZES)(
    '%i items: one push = one commit and no unchanged re-renders, bump touches one row',
    async (size) => {
      const orders = Math.round(size / ITEMS_PER_ORDER);
      const items = orders * ITEMS_PER_ORDER;
      vi.mocked(boardApi.get).mockResolvedValue({ station, orders: board(size) });
      useKDSStore.setState({ stationId: 'st-1', locationId: 'loc-1', orders: [] });

      let t = performance.now();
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
      const mountMs = performance.now() - t;
      expect(document.querySelectorAll('article')).toHaveLength(orders);

      const pushMs: number[] = [];
      for (let n = 0; n < PUSHES; n++) {
        renders.mockClear();
        commits = 0;
        const snapshot = board(size);
        t = performance.now();
        act(() => emitWs('board:sync', { station, orders: snapshot }));
        pushMs.push(performance.now() - t);
        expect(commits).toBe(1);
        // Identical content: memoised cards and rows must not re-render at all.
        expect(renders.mock.calls.length).toBe(0);
      }

      // One item changes status in a full snapshot: only its card and its row re-render.
      renders.mockClear();
      const changed = board(size);
      changed[0]!.items[0]!.status = 'sent';
      act(() => emitWs('board:sync', { station, orders: changed }));
      expect(renders.mock.calls.length).toBe(2);

      const bumpMs: number[] = [];
      for (let n = 0; n < PUSHES; n++) {
        renders.mockClear();
        t = performance.now();
        act(() => useKDSStore.setState({ bumpingIds: [`it-${n}-0`] }));
        bumpMs.push(performance.now() - t);
        // Only the row that gains the flag and the one that loses it re-render.
        expect(renders.mock.calls.length).toBeLessThanOrEqual(2);
      }

      const push = median(pushMs);
      const bump = median(bumpMs);
      const perItemMs = PUSHES_PER_ITEM * push + BUMPS_PER_ITEM * bump;
      // Items/min the screen sustains while spending at most half of each minute on rendering.
      const itemsPerMin = Math.floor((0.5 * 60_000) / perItemMs);
      console.log(
        `[kds-capacity] items=${items} mountMs=${mountMs.toFixed(0)} pushMs=${push.toFixed(1)} ` +
          `bumpMs=${bump.toFixed(1)} push<50=${push < 50} push<100=${push < 100} itemsPerMin@50%=${itemsPerMin}`
      );
    }
  );
});
