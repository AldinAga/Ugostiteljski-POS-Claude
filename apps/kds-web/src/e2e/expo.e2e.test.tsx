import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import client from '@/api/client';
import { Expo } from '@/routes/Expo';
import { useSettingsStore } from '@/stores/settingsStore';
import { useKDSStore } from '@/stores/kdsStore';
import type { ExpoOrder, ExpoResponse, ExpoStation, ExpoStationStatus } from '@/types/kds';

// Only the network is faked: the real axios client (with its interceptors), expoApi,
// useExpoSync, the Zustand settings store, Expo and ExpoCard all run for real.
type Reply = ExpoResponse | Error | Promise<ExpoResponse>;
let replies: Reply[] = [];
let last: Reply = { orders: [] };
const requests: InternalAxiosRequestConfig[] = [];
const originalAdapter = client.defaults.adapter;
let licenceState = 'VALID';
let statusReads = 0;

const adapter: AxiosAdapter = async (config) => {
  // The licence banner reads this on mount; it is not a poll, so it must not skew the request counts.
  if (config.url === '/licence/status') {
    statusReads += 1;
    return { data: { state: licenceState }, status: 200, statusText: 'OK', headers: {}, config };
  }
  requests.push(config);
  const reply = replies.length > 0 ? replies.shift()! : last;
  last = reply;
  const data = await reply;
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
  stations: [st('kuhinja', 'queued', 'Kuhinja')],
  overallState: 'IN_PROGRESS',
  allReady: false,
  oldestQueuedAt: '2026-12-08T10:00:00Z',
  allReadyAt: null,
  ...over,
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

const flush = () => act(async () => {});
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const card = (title: string) => screen.getByRole('heading', { name: title }).closest('article')!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:10:00Z'));
  requests.length = 0;
  replies = [];
  last = { orders: [] };
  client.defaults.adapter = adapter;
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
  useKDSStore.setState({ licenceLocked: null });
  licenceState = 'VALID';
  statusReads = 0;
});

afterEach(() => {
  cleanup();
  client.defaults.adapter = originalAdapter;
  vi.useRealTimers();
});

describe('Expo screen (e2e over a faked network)', () => {
  it('under an expired licence with a live board the banner promises reading, politely, and a renewal lifts it within a minute', async () => {
    // The early re-read is paced on the monotonic clock, so fake it too (a second
    // useFakeTimers call without useRealTimers keeps the first configuration).
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
    });
    vi.setSystemTime(new Date('2026-12-08T10:10:00Z'));
    licenceState = 'EXPIRED';
    replies = [{ orders: [order('1')] }];
    renderExpo();
    await flush();
    expect(statusReads).toBe(1);
    const banner = screen.getByTestId('licence-banner');
    expect(banner).toHaveTextContent(
      /^Licenca je istekla\. Postojeće narudžbe možete pregledati i završavati; nove narudžbe i izmene su zaključane\.$/
    );
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveAttribute('aria-live', 'polite');

    // Polls succeed every 3 s under the lock; they ask for a status re-read at most once a minute.
    await tick(60_000 - 3000);
    expect(statusReads).toBe(1);

    licenceState = 'VALID';
    await tick(3000);
    expect(statusReads).toBe(2);
    expect(banner).toHaveTextContent(/^$/);
  });

  it('a refused expo read under an expired licence promises nothing', async () => {
    licenceState = 'EXPIRED';
    client.defaults.adapter = async (config) => {
      if (config.url === '/licence/status') return adapter(config);
      throw new AxiosError('Payment Required', 'ERR_BAD_REQUEST', config, null, {
        status: 402,
        statusText: 'Payment Required',
        headers: {},
        config,
        data: { statusCode: 402, code: 'subscription_expired' },
      });
    };
    renderExpo();
    await flush();
    expect(screen.getByTestId('licence-banner')).toHaveTextContent(
      /^Licenca je istekla\. Obratite se podršci\.$/
    );
  });

  it('shows every station of an order as a chip with its Serbian status', async () => {
    replies = [
      {
        orders: [
          order('1', {
            stations: [
              st('s1', 'queued', 'Hladna kuhinja'),
              st('s2', 'preparing', 'Rostilj'),
              st('s3', 'partially_ready', 'Pecenje'),
              st('s4', 'ready', 'Sank'),
              st('s5', 'cancelled', 'Poslastice'),
            ],
          }),
        ],
      },
    ];
    renderExpo();
    await flush();

    expect(requests[0]?.url).toBe('/kds/expo');
    expect(requests[0]?.params).toEqual({ locationId: 'loc-1' });

    const chips = within(card('Sto 1')).getAllByRole('listitem');
    expect(chips.map((c) => c.textContent)).toEqual([
      'Hladna kuhinjaČeka',
      'RostiljU pripremi',
      'PecenjeDelimično spremno',
      'SankSpremno',
      'PoslasticeOtkazano',
    ]);
    expect(chips.map((c) => c.getAttribute('data-ready'))).toEqual([
      'false',
      'false',
      'false',
      'true',
      'false',
    ]);
    expect(screen.getByText('Povezano')).toBeInTheDocument();
  });

  it('puts all-ready orders first, then the longest waiting', async () => {
    replies = [
      {
        orders: [
          order('A', { oldestQueuedAt: '2026-12-08T10:05:00Z' }),
          order('B', { oldestQueuedAt: '2026-12-08T10:01:00Z' }),
          order('C', { oldestQueuedAt: '2026-12-08T10:09:00Z', allReady: true }),
          order('D', { oldestQueuedAt: '2026-12-08T10:03:00Z', allReady: true }),
        ],
      },
    ];
    renderExpo();
    await flush();
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(titles).toEqual(['Sto D', 'Sto C', 'Sto B', 'Sto A']);
  });

  it('flips a card to SVE SPREMNO when the next poll reports the last station ready', async () => {
    const waiting = order('7', {
      stations: [st('k', 'ready', 'Kuhinja'), st('g', 'preparing', 'Rostilj')],
    });
    const done = order('7', {
      allReady: true,
      overallState: 'READY',
      stations: [st('k', 'ready', 'Kuhinja'), st('g', 'ready', 'Rostilj')],
    });
    replies = [{ orders: [waiting] }, { orders: [done] }];
    renderExpo();
    await flush();

    expect(card('Sto 7')).not.toHaveAttribute('data-all-ready');
    expect(screen.queryByText('SVE SPREMNO')).not.toBeInTheDocument();
    expect(within(card('Sto 7')).getByText('U pripremi')).toBeInTheDocument();

    expect(screen.queryByText(/^Spremno za izdavanje/)).toBeNull();
    await tick(3000);

    expect(card('Sto 7')).toHaveAttribute('data-all-ready', 'true');
    expect(screen.getByText('Spremno za izdavanje: #7, Sto 7')).toHaveAttribute('role', 'status');
    expect(within(card('Sto 7')).getByText('SVE SPREMNO')).toBeInTheDocument();
    expect(within(card('Sto 7')).queryByText('U pripremi')).not.toBeInTheDocument();
  });

  it('polls every 3000 ms, not earlier', async () => {
    replies = [{ orders: [order('1')] }];
    renderExpo();
    await flush();
    expect(requests).toHaveLength(1);

    await tick(2999);
    expect(requests).toHaveLength(1);
    await tick(1);
    expect(requests).toHaveLength(2);
    await tick(3000);
    expect(requests).toHaveLength(3);
  });

  it('keeps a single request in flight while a response is pending', async () => {
    let resolve!: (v: ExpoResponse) => void;
    replies = [new Promise<ExpoResponse>((r) => (resolve = r))];
    renderExpo();
    await flush();
    expect(screen.getByText('Učitavanje…')).toBeInTheDocument();

    await tick(9000);
    expect(requests).toHaveLength(1);

    await act(async () => resolve({ orders: [order('1')] }));
    expect(screen.getByText('Sto 1')).toBeInTheDocument();
    await tick(3000);
    expect(requests).toHaveLength(2);
  });

  it('keeps the old orders and shows an error when a poll fails, then recovers', async () => {
    replies = [
      { orders: [order('1')] },
      new AxiosError('Network Error', 'ERR_NETWORK'),
      { orders: [order('2')] },
    ];
    // An Error entry means "reject": wrap so the adapter throws instead of returning it.
    const original = adapter;
    client.defaults.adapter = async (config) => {
      const next = replies[0];
      if (config.url !== '/licence/status' && next instanceof Error) {
        replies.shift();
        requests.push(config);
        throw next;
      }
      return original(config);
    };
    renderExpo();
    await flush();
    expect(screen.getByText('Povezano')).toBeInTheDocument();

    await tick(3000);
    expect(screen.getByText('Nema veze sa serverom.')).toHaveAttribute('role', 'alert');
    expect(screen.getByText('Sto 1')).toBeInTheDocument();
    expect(screen.getByText('Bez veze')).toBeInTheDocument();

    await tick(3000);
    expect(screen.queryByText('Nema veze sa serverom.')).not.toBeInTheDocument();
    expect(screen.queryByText('Sto 1')).not.toBeInTheDocument();
    expect(screen.getByText('Sto 2')).toBeInTheDocument();
    expect(screen.getByText('Povezano')).toBeInTheDocument();
  });

  it('shows the empty state when there are no orders', async () => {
    replies = [{ orders: [] }];
    renderExpo();
    await flush();
    expect(screen.getByText('Nema narudžbi u pripremi')).toBeInTheDocument();
    expect(screen.getByText('Povezano')).toBeInTheDocument();
  });

  it('asks for a location and makes no request without one', async () => {
    useSettingsStore.setState({ locationId: '' });
    renderExpo();
    await tick(10000);
    expect(screen.getByText('Nije podešena lokacija')).toBeInTheDocument();
    expect(requests).toHaveLength(0);
  });
});
