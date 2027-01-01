import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError, type AxiosAdapter } from 'axios';
import client from '@/api/client';
import { Header } from '@/components/Header';
import { Station } from '@/routes/Station';
import { useAuthStore } from '@/stores/authStore';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';

// Whole outage cycle as the kitchen sees it when the gateway serves its own copy of the board:
// live cloud board -> gateway answers with source:'local' -> a bump is queued (202) -> the cloud
// is back and the board turns live again with the queued status confirmed. Only the network is
// faked (axios adapter and the socket ticket); client, Station, useBoardSync and the store run.
vi.mock('@/utils/wsAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/wsAuth')>()),
  openAuthenticatedWebSocket: vi.fn(async () => {
    throw new Error('Request failed with status code 503');
  }),
  openLocalWebSocket: vi.fn(async () => {
    throw new Error('Request failed with status code 503');
  }),
}));
vi.mock('@/components/AuthProvider', () => ({ useAuth: () => ({ logout: vi.fn() }) }));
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

const board = (source: 'cloud' | 'local', status: 'preparing' | 'ready', pendingSync = false) => ({
  station: { id: 's1', code: 'K', name: 'Kuhinja' },
  ...(source === 'local' ? { source: 'local' } : {}),
  orders: [
    {
      orderId: 'o1',
      orderNumber: 'O1',
      status: 'sent',
      type: 'normal',
      elapsedSeconds: 0,
      items: [
        {
          id: 'o1-i1',
          status,
          name: 'Jelo',
          productName: 'Jelo',
          quantity: 1,
          elapsedSeconds: 0,
          modifiers: [],
          pendingSync,
        },
      ],
      readyItems: [],
    },
  ],
});

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const itemStatus = () => useKDSStore.getState().orders[0]!.items[0]!.status;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  localStorage.clear();
  calls.length = 0;
  boardReply = { status: 200, data: board('cloud', 'preparing') };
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

describe('KDS outage cycle through the gateway local board', () => {
  it('goes not-live on the local board, keeps a queued bump, and confirms it when the cloud returns', async () => {
    render(
      <MemoryRouter initialEntries={['/station/s1']}>
        <Header />
        <Routes>
          <Route path="/station/:stationId" element={<Station />} />
        </Routes>
      </MemoryRouter>
    );
    await tick(0);
    expect(screen.getByText('#O1')).toBeInTheDocument();
    expect(useKDSStore.getState().boardSource).toBe('cloud');

    // The cloud link drops: the gateway now answers with its own copy.
    boardReply = { status: 200, data: board('local', 'preparing') };
    await tick(3000);
    expect(useKDSStore.getState().boardSource).toBe('local');
    expect(screen.getByText(/^Nije uživo/)).toBeInTheDocument();
    expect(screen.getByText('#O1')).toBeInTheDocument();

    // A bump on the local board is queued by the gateway (202), not lost and not claimed as done.
    bumpReply = { status: 202, data: { pendingSync: true } };
    await act(async () => {
      await useKDSStore.getState().bumpItem('o1', 'o1-i1', 'ready');
    });
    expect(itemStatus()).toBe('ready');
    expect(useKDSStore.getState().queuedBumps['o1-i1']).toBeDefined();

    // An older local snapshot must not push the item back while the cloud is still away.
    boardReply = { status: 200, data: board('local', 'preparing') };
    await tick(3000);
    expect(itemStatus()).toBe('ready');

    // The cloud is back and has the status: the board is live and the queue entry is gone.
    boardReply = { status: 200, data: board('cloud', 'ready') };
    await tick(3000);
    expect(useKDSStore.getState().boardSource).toBe('cloud');
    expect(screen.queryByText(/Nije uživo/)).toBeNull();
    expect(itemStatus()).toBe('ready');
    expect(useKDSStore.getState().queuedBumps).toEqual({});
    expect(calls.filter((c) => c.startsWith('patch'))).toHaveLength(1);
  });
});
