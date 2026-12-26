import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError, type AxiosAdapter } from 'axios';
import client from '@/api/client';
import { Station } from '@/routes/Station';
import { useAuthStore } from '@/stores/authStore';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { boardCacheKey } from '@/utils/boardCache';
import { CONNECTION_LOSS_THRESHOLD_MS } from '@/hooks/useConnectionLossAlert';

// Kitchen screen served by the site gateway while the gateway's link to the cloud is down. The
// gateway keeps no kitchen board of its own: /api/backend/* is a plain reverse proxy, so an
// outage reaches the screen as the proxy's 5xx. Only the network is faked (axios adapter and the
// socket ticket); the real client with its interceptors, Station, useBoardSync and the store run.
vi.mock('@/utils/wsAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/wsAuth')>()),
  // The kitchen socket goes through the same dead proxy: it never opens.
  openAuthenticatedWebSocket: vi.fn(async () => {
    throw new Error('Request failed with status code 503');
  }),
}));
vi.mock('@/utils/sound', () => ({
  playNewOrderSound: vi.fn(),
  playAlertSound: vi.fn(),
  installAudioUnlock: vi.fn(() => () => undefined),
  isAudioLocked: vi.fn(() => false),
}));

type Reply = { status: number; data?: unknown };
let boardReply: Reply = { status: 200 };
let bumpReply: Reply = { status: 200, data: {} };
const calls: string[] = [];
const originalAdapter = client.defaults.adapter;

const adapter: AxiosAdapter = async (config) => {
  const url = config.url ?? '';
  const reply: Reply =
    url === '/licence/status'
      ? { status: 200, data: { state: 'VALID' } }
      : url === '/kds/board'
        ? boardReply
        : bumpReply;
  if (url !== '/licence/status') calls.push(`${config.method} ${url}`);
  const response = { data: reply.data, status: reply.status, statusText: '', headers: {}, config };
  if (reply.status >= 400) {
    throw new AxiosError(
      `Request failed with status code ${reply.status}`,
      'ERR_BAD_RESPONSE',
      config,
      null,
      response
    );
  }
  return response;
};

// What @fastify/http-proxy answers when the upstream is unreachable (English body, no gateway code).
const proxyDown = (status = 503): Reply => ({
  status,
  data: {
    statusCode: status,
    code: 'FST_REPLY_FROM_CONNECTION_ERROR',
    error: 'Service Unavailable',
    message: 'connect ECONNREFUSED',
  },
});

const board = (ids: string[]) => ({
  station: { id: 's1', code: 'K', name: 'Kuhinja' },
  orders: ids.map((id) => ({
    orderId: id,
    orderNumber: id.toUpperCase(),
    status: 'sent',
    type: 'normal',
    elapsedSeconds: 0,
    items: [
      {
        id: `${id}-i1`,
        status: 'preparing',
        name: 'Jelo',
        productName: 'Jelo',
        quantity: 1,
        elapsedSeconds: 0,
        modifiers: [],
      },
    ],
    readyItems: [],
  })),
});
const live = (ids: string[]): Reply => ({ status: 200, data: board(ids) });

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const banner = () => screen.queryByText(/Veza sa serverom je prekinuta/);
const itemStatus = () => useKDSStore.getState().orders[0]!.items[0]!.status;

function renderStation() {
  return render(
    <MemoryRouter initialEntries={['/station/s1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  localStorage.clear();
  calls.length = 0;
  boardReply = live(['o1', 'o2']);
  bumpReply = { status: 200, data: {} };
  client.defaults.adapter = adapter;
  useAuthStore.setState({ user: { tenantId: 't1' } as never });
  useSettingsStore.setState({ locationId: 'l1', fullscreen: false, soundEnabled: false });
  useKDSStore.getState().clearStation();
});

afterEach(() => {
  cleanup();
  client.defaults.adapter = originalAdapter;
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('KDS behind the gateway while the gateway has no cloud', () => {
  it('a gateway that answers 200 shows the orders with no false "no connection" claim', async () => {
    renderStation();
    await tick(0);
    expect(screen.getByText('#O1')).toBeInTheDocument();
    await tick(CONNECTION_LOSS_THRESHOLD_MS * 2);
    // Socket never opens but every poll answers 200: no read-failure text, no unpairing.
    expect(useKDSStore.getState().error).toBeNull();
    expect(useKDSStore.getState().readFailed).toBe(false);
    expect(screen.queryByText(/Nije moguće učitati/)).toBeNull();
    expect(screen.getByText('#O2')).toBeInTheDocument();
  });

  it('an outage keeps the orders on screen, says so, and recovers by itself', async () => {
    renderStation();
    await tick(0);
    expect(screen.getByText('#O1')).toBeInTheDocument();

    boardReply = proxyDown(503);
    await tick(3000);
    // Not an empty board and not the "no orders" claim; unpairing is not triggered by an uncoded 503.
    expect(screen.getByText('#O1')).toBeInTheDocument();
    expect(screen.queryByText('Nema aktivnih narudžbi')).toBeNull();
    expect(screen.getByText(/Nema veze sa oblakom/)).toBeInTheDocument();
    expect(useKDSStore.getState().isConnected).toBe(false);
    expect(useKDSStore.getState().readFailed).toBe(true);
    expect(banner()).toBeNull(); // below the threshold
    await tick(CONNECTION_LOSS_THRESHOLD_MS);
    expect(banner()).toBeInTheDocument();

    // The cloud comes back: the next fallback poll (3 s) restores everything with no reload.
    boardReply = live(['o1', 'o3']);
    await tick(3000);
    expect(screen.getByText('#O3')).toBeInTheDocument();
    expect(screen.queryByText(/Nije moguće učitati/)).toBeNull();
    expect(useKDSStore.getState().isConnected).toBe(true);
    expect(useKDSStore.getState().readFailed).toBe(false);
  });

  it('a screen restarted during the outage shows the saved board, labelled, not an empty one', async () => {
    useKDSStore.getState().setStation({ id: 's1', locationId: 'l1' });
    useKDSStore.getState().setBoard(board(['o1']) as never);
    expect(localStorage.getItem(boardCacheKey('l1', 's1')!)).not.toBeNull();
    useKDSStore.getState().clearStation(); // the restart: memory is gone, localStorage stays

    boardReply = proxyDown(504);
    renderStation();
    await tick(0);
    expect(screen.getByText('#O1')).toBeInTheDocument();
    expect(screen.getByText(/Poslednje stanje .* Nije uživo\./)).toBeInTheDocument();
    expect(screen.queryByText('Narudžbe trenutno nisu dostupne')).toBeNull();
  });

  it('a bump during the outage is not queued: it fails once, rolls back, and works after recovery', async () => {
    renderStation();
    await tick(0);
    bumpReply = proxyDown(503);
    await act(async () => {
      await useKDSStore.getState().bumpItem('o1', 'o1-i1', 'ready');
    });
    expect(itemStatus()).toBe('preparing'); // the gateway never took it, the screen does not pretend
    expect(useKDSStore.getState().bumpingIds).toEqual([]);
    await tick(CONNECTION_LOSS_THRESHOLD_MS * 3);
    expect(calls.filter((c) => c.startsWith('patch'))).toHaveLength(1); // no hidden retry queue

    bumpReply = { status: 200, data: {} };
    await act(async () => {
      await useKDSStore.getState().bumpItem('o1', 'o1-i1', 'ready');
    });
    expect(itemStatus()).toBe('ready');
    expect(calls.filter((c) => c.startsWith('patch'))).toHaveLength(2);
  });
});
