import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardApi, licenceApi } from '@/api/endpoints';
import { Station } from '@/routes/Station';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { playNewOrderSound } from '@/utils/sound';
import { openAuthenticatedWebSocket } from '@/utils/wsAuth';

// End-to-end resilience of the kitchen screen: the real Station + useBoardSync + useWebSocket +
// store, with only the network edges (ticket/socket, REST) and the speaker faked.
vi.mock('@/utils/wsAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/wsAuth')>()),
  openAuthenticatedWebSocket: vi.fn(),
}));
vi.mock('@/api/endpoints', () => ({
  boardApi: { get: vi.fn(), bump: vi.fn() },
  licenceApi: { status: vi.fn() },
}));
vi.mock('@/utils/sound', () => ({
  playNewOrderSound: vi.fn(),
  playAlertSound: vi.fn(),
  installAudioUnlock: vi.fn(() => () => undefined),
  isAudioLocked: vi.fn(() => false),
}));

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  sent: string[] = [];
  constructor() {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  /** Gateway accepted the socket and the cloud answered the subscribe with a snapshot. */
  serve(orderIds: string[]) {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify(snapshot(orderIds)) } as MessageEvent);
  }
}

const snapshot = (ids: string[]) => ({
  type: 'board:sync',
  payload: board(ids),
});
const board = (ids: string[]) => ({
  station: { id: 'st-1', code: 'K', name: 'Kuhinja' },
  orders: ids.map((id) => ({
    orderId: id,
    orderNumber: id.toUpperCase(),
    status: 'sent',
    type: 'normal',
    elapsedSeconds: 0,
    items: [{ id: `${id}-i1`, status: 'preparing', name: 'Jelo', quantity: 1, modifiers: [] }],
    readyItems: [],
  })),
});

const openSocket = vi.mocked(openAuthenticatedWebSocket);
const getBoard = vi.mocked(boardApi.get);
const bump = vi.mocked(boardApi.bump);
const cur = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
const flush = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const orderIds = () =>
  useKDSStore
    .getState()
    .orders.map((o) => o.orderId)
    .sort();

function renderStation() {
  return render(
    <MemoryRouter initialEntries={['/station/st-1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // zero jitter unless a test says otherwise
  FakeWebSocket.instances = [];
  vi.clearAllMocks();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  openSocket.mockImplementation(async () => ({
    socket: new FakeWebSocket() as unknown as WebSocket,
    ticket: 't',
  }));
  getBoard.mockResolvedValue(board(['o1', 'o2']) as never);
  bump.mockResolvedValue({} as never);
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false, soundEnabled: true });
  useKDSStore.getState().clearStation();
});

afterEach(() => {
  vi.mocked(Math.random).mockRestore();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('KDS resilience', () => {
  it('(a) reconnects with growing backoff after /ws/kds drops, and after the gateway answers 502', async () => {
    renderStation();
    await flush(0);
    cur().serve(['o1', 'o2']);
    expect(useKDSStore.getState().wsConnected).toBe(true);

    // /ws/kds drops: first retry after the base interval (3 s).
    act(() => cur().close());
    await flush(2999);
    expect(openSocket).toHaveBeenCalledTimes(1);
    // Gateway is down too: the ticket fetch itself fails (HTTP 502 / network error).
    openSocket.mockRejectedValue(new Error('Request failed with status code 502'));
    await flush(1);
    expect(openSocket).toHaveBeenCalledTimes(2);
    await flush(5999);
    expect(openSocket).toHaveBeenCalledTimes(2); // second wait doubled to 6 s
    await flush(1);
    expect(openSocket).toHaveBeenCalledTimes(3);
    await flush(11_999);
    expect(openSocket).toHaveBeenCalledTimes(3); // third wait is 12 s
    await flush(1);
    expect(openSocket).toHaveBeenCalledTimes(4);

    // Gateway is back: the next attempt gets a socket.
    openSocket.mockImplementation(async () => ({
      socket: new FakeWebSocket() as unknown as WebSocket,
      ticket: 't',
    }));
    await flush(24_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('(b) shows the stale banner when the link breaks and clears it when the snapshot arrives', async () => {
    renderStation();
    await flush(0);
    cur().serve(['o1']);
    expect(screen.queryByText(/zastarjeli/)).toBeNull();
    // The Uživo/Oflajn chip lives in Header, not Station: assert the store flag it reads.
    expect(useKDSStore.getState().wsConnected).toBe(true);

    getBoard.mockRejectedValue(new Error('Request failed with status code 503'));
    act(() => cur().close());
    expect(screen.getByText(/zastarjeli/)).toBeInTheDocument();
    expect(useKDSStore.getState().wsConnected).toBe(false);
    expect(screen.getByText('#O1')).toBeInTheDocument(); // orders stay while stale

    // Stays up through failed polls and failed reconnects.
    await flush(10_000);
    expect(screen.getByText(/zastarjeli/)).toBeInTheDocument();

    getBoard.mockResolvedValue(board(['o1']) as never);
    await flush(30_000);
    cur().serve(['o1']);
    expect(screen.queryByText(/zastarjeli/)).toBeNull();
    expect(useKDSStore.getState().wsConnected).toBe(true);
  });

  it('(c) resyncs from the snapshot after reconnect and does not lose or duplicate an offline bump', async () => {
    renderStation();
    await flush(0);
    cur().serve(['o1', 'o2']);
    const subscribesBefore = cur().sent.filter((m) => m.includes('board:subscribe')).length;
    expect(subscribesBefore).toBe(1);

    act(() => cur().close());
    bump.mockRejectedValueOnce(new Error('Network Error'));
    // Offline tap, twice in a row (impatient cook): only one request, state rolled back.
    const tap = (to: 'ready' | 'preparing' = 'ready') =>
      useKDSStore.getState().bumpItem('o1', 'o1-i1', to);
    let first!: Promise<void>;
    act(() => {
      first = tap();
      void tap('preparing'); // differs from the optimistic status, so only the in-flight guard stops it
    });
    await act(async () => {
      await first;
    });
    expect(bump).toHaveBeenCalledTimes(1);
    const item = useKDSStore.getState().orders.find((o) => o.orderId === 'o1')!.items[0]!;
    expect(item.status).toBe('preparing'); // not shown as done when the server never got it
    expect(useKDSStore.getState().bumpingIds).toEqual([]); // not stuck "in progress"

    // Reconnect: the server's snapshot is the truth. o1 was bumped by someone else, o3 is new.
    await flush(3000);
    cur().serve(['o2', 'o3']);
    expect(orderIds()).toEqual(['o2', 'o3']);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(cur().sent.filter((m) => m.includes('board:subscribe'))).toHaveLength(1);

    // The retry after the link is back goes out exactly once.
    await act(async () => {
      await useKDSStore.getState().bumpItem('o2', 'o2-i1', 'ready');
    });
    expect(bump).toHaveBeenCalledTimes(2);
  });

  it('(d) never storms: waits are capped at 30 s, jittered within +-15 %, and one timer at a time', async () => {
    openSocket.mockRejectedValue(new Error('Request failed with status code 502'));
    renderStation();
    await flush(0);
    // Ten minutes of outage: 3, 6, 12, 24, then 30 s each, never faster.
    await flush(600_000);
    const calls = openSocket.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(1 + 4 + Math.ceil((600_000 - 45_000) / 30_000));
    expect(calls).toBeGreaterThanOrEqual(15);
    // Pending retry timers: exactly one reconnect timer (plus the stations' own 1 s/3 s intervals;
    // the licence status re-read rides the 1 s clock and adds none).
    expect(vi.getTimerCount()).toBeLessThanOrEqual(3);
  });

  it('(d3) re-reads the licence status every 5 minutes on the station clock, without a timer of its own', async () => {
    const status = vi.mocked(licenceApi.status);
    status.mockResolvedValue({ state: 'VALID' });
    renderStation();
    await flush(0);
    expect(status).toHaveBeenCalledTimes(1);
    await flush(5 * 60_000 - 1000);
    expect(status).toHaveBeenCalledTimes(1);
    await flush(1000);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('(d2) jitter moves the first retry by at most 15 % (Math.random extremes)', async () => {
    vi.mocked(Math.random).mockReturnValue(0); // -15 % => 2550 ms
    openSocket.mockRejectedValue(new Error('Request failed with status code 502'));
    renderStation();
    await flush(0);
    expect(openSocket).toHaveBeenCalledTimes(1);
    await flush(2549);
    expect(openSocket).toHaveBeenCalledTimes(1);
    await flush(1);
    expect(openSocket).toHaveBeenCalledTimes(2);
  });

  it('(e) does not ring again for tickets the kitchen already had, only for ones that arrived while offline', async () => {
    renderStation();
    await flush(0);
    cur().serve(['o1', 'o2']); // first load: silent
    expect(playNewOrderSound).not.toHaveBeenCalled();

    act(() => cur().close());
    await flush(3000);
    cur().serve(['o1', 'o2']); // same board after reconnect: silent
    expect(playNewOrderSound).not.toHaveBeenCalled();

    act(() => cur().close());
    await flush(3000);
    cur().serve(['o1', 'o2', 'o3']); // o3 really arrived in the blind window: one beep
    expect(playNewOrderSound).toHaveBeenCalledTimes(1);
    // Station renders two role=status regions (announcer + stale notice), so assert on the announcer's own presence.
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
  });
});
