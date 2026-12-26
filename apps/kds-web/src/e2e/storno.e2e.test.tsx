import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import client from '@/api/client';
import { Expo } from '@/routes/Expo';
import { useSettingsStore } from '@/stores/settingsStore';
import type { ExpoOrder, ExpoResponse, ExpoStation, ExpoStationStatus } from '@/types/kds';

// Storno / refundDisposition on the kitchen screens. The server (kds.service) drops voided and
// cancelled orders from the expo feed; refundDisposition is a catalog/inventory (stock) concern
// and never reaches the KDS payload. These tests pin what the screen does with that contract.
let replies: ExpoResponse[] = [];
let last: ExpoResponse = { orders: [] };
const requests: InternalAxiosRequestConfig[] = [];
const originalAdapter = client.defaults.adapter;

const adapter: AxiosAdapter = async (config) => {
  // The licence banner reads this on mount; it is not a poll, so it must not skew the request counts.
  if (config.url === '/licence/status') {
    return { data: { state: 'VALID' }, status: 200, statusText: 'OK', headers: {}, config };
  }
  requests.push(config);
  const data = replies.length > 0 ? replies.shift()! : last;
  last = data;
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

const st = (id: string, status: ExpoStationStatus, name = id): ExpoStation => ({
  stationId: id,
  stationCode: id,
  stationName: name,
  status,
  ticketCount: 1,
  oldestQueuedAt: '2026-12-08T10:00:00Z',
  readyAt: null,
});

const order = (id: string, over: Partial<ExpoOrder> = {}): ExpoOrder => ({
  orderId: id,
  orderNumber: id,
  status: 'sent',
  tableId: id,
  tableName: `Sto ${id}`,
  areaName: null,
  stations: [st('kuhinja', 'preparing', 'Kuhinja')],
  overallState: 'IN_PROGRESS',
  allReady: false,
  oldestQueuedAt: '2026-12-08T10:00:00Z',
  allReadyAt: null,
  ...over,
});

const flush = () => act(async () => {});
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function renderExpo() {
  return render(
    <MemoryRouter initialEntries={['/expo']}>
      <Routes>
        <Route path="/expo" element={<Expo />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:10:00Z'));
  requests.length = 0;
  replies = [];
  last = { orders: [] };
  client.defaults.adapter = adapter;
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
});

afterEach(() => {
  cleanup();
  client.defaults.adapter = originalAdapter;
  vi.useRealTimers();
});

describe('Expo: storno', () => {
  it('a voided order leaves the screen on the next poll while the others stay', async () => {
    replies = [
      { orders: [order('1'), order('2')] },
      { orders: [order('2')] }, // order 1 voided at the till
    ];
    renderExpo();
    await flush();
    expect(screen.getByRole('heading', { name: 'Sto 1' })).toBeInTheDocument();

    await tick(3000);
    expect(screen.queryByRole('heading', { name: 'Sto 1' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Sto 2' })).toBeInTheDocument();
  });

  it('a cancelled station chip reads Otkazano and does not count as ready', async () => {
    replies = [
      {
        orders: [
          order('1', {
            stations: [st('s1', 'ready', 'Rostilj'), st('s2', 'cancelled', 'Poslastice')],
          }),
        ],
      },
    ];
    renderExpo();
    await flush();

    const chips = within(
      screen.getByRole('heading', { name: 'Sto 1' }).closest('article')!
    ).getAllByRole('listitem');
    expect(chips.map((c) => c.textContent)).toEqual(['RostiljSpremno', 'PoslasticeOtkazano']);
    expect(chips[1]!.getAttribute('data-ready')).toBe('false');
  });

  it('ignores refundDisposition (stock concern) if the payload ever carries it', async () => {
    const withDisposition = {
      ...order('1'),
      refundDisposition: 'return_to_stock',
      stations: [{ ...st('s1', 'preparing', 'Kuhinja'), refundDisposition: 'waste' }],
    } as unknown as ExpoOrder;
    replies = [{ orders: [withDisposition] }];
    renderExpo();
    await flush();

    const article = screen.getByRole('heading', { name: 'Sto 1' }).closest('article')!;
    expect(article.textContent).not.toMatch(/return_to_stock|waste/);
    expect(within(article).getAllByRole('listitem')[0]!.textContent).toBe('KuhinjaU pripremi');
  });
});
