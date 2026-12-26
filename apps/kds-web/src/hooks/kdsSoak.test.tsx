import { act, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardApi, licenceApi } from '@/api/endpoints';
import { Station } from '@/routes/Station';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { openAuthenticatedWebSocket } from '@/utils/wsAuth';

// Long-running kitchen screen: hundreds of link drops on the real Station + useBoardSync +
// useWebSocket + store, with only the network edges faked (same harness as kdsResilience).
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
  constructor() {
    FakeWebSocket.instances.push(this);
  }
  send() {}
  /** Like a browser: the close event comes after the closing handshake, not inside close(). */
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.(), 0);
  }
  serve(ids: string[]) {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
    this.onmessage?.({
      data: JSON.stringify({ type: 'board:sync', payload: board(ids) }),
    } as MessageEvent);
  }
}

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
const renderStation = () =>
  render(
    <MemoryRouter initialEntries={['/station/st-1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );

let liveIds: string[] = [];
let boardInFlight = 0;
let maxBoardInFlight = 0;
let boardAnswer: () => Promise<unknown> = async () => board(liveIds);

// Every listener added to window or document and not removed yet.
const liveListeners = new Set<string>();
const listenerIds = new WeakMap<object, number>();
let nextListenerId = 0;
function trackListeners(target: Window | Document, name: string) {
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  const key = (type: string, l: EventListenerOrEventListenerObject | null) => {
    if (!l) return '';
    if (!listenerIds.has(l)) listenerIds.set(l, ++nextListenerId);
    return `${name}:${type}:${listenerIds.get(l)}`;
  };
  type Listener = EventListenerOrEventListenerObject;
  vi.spyOn(target, 'addEventListener').mockImplementation(
    (type: string, l: Listener, o?: boolean | AddEventListenerOptions) => {
      liveListeners.add(key(type, l));
      add(type, l, o);
    }
  );
  vi.spyOn(target, 'removeEventListener').mockImplementation(
    (type: string, l: Listener, o?: boolean | EventListenerOptions) => {
      liveListeners.delete(key(type, l));
      remove(type, l, o);
    }
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // zero jitter
  FakeWebSocket.instances = [];
  vi.clearAllMocks();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  openSocket.mockImplementation(async () => ({
    socket: new FakeWebSocket() as unknown as WebSocket,
    ticket: 't',
  }));
  liveIds = ['o0', 'o1'];
  boardInFlight = 0;
  maxBoardInFlight = 0;
  boardAnswer = async () => board(liveIds);
  getBoard.mockImplementation(async () => {
    boardInFlight += 1;
    maxBoardInFlight = Math.max(maxBoardInFlight, boardInFlight);
    try {
      return (await boardAnswer()) as never;
    } finally {
      boardInFlight -= 1;
    }
  });
  bump.mockResolvedValue({ pendingSync: true } as never);
  vi.mocked(licenceApi.status).mockResolvedValue({ state: 'VALID' });
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false, soundEnabled: true });
  useKDSStore.getState().clearStation();
  liveListeners.clear();
  trackListeners(window, 'window');
  trackListeners(document, 'document');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('KDS soak: many link drops', () => {
  it('keeps one board read in flight against a gateway that hangs until the 10 s timeout', async () => {
    openSocket.mockRejectedValue(new Error('Request failed with status code 502')); // WS down
    boardAnswer = () =>
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout of 10000ms exceeded')), 10_000)
      );
    renderStation();
    await flush(120_000);
    expect(maxBoardInFlight).toBe(1);
    // Still polling: one read after another, not given up.
    expect(getBoard.mock.calls.length).toBeGreaterThanOrEqual(9);
  });

  it('after 500 drops (close, 502 ticket, 5xx board, offline/online, remount) nothing has piled up', async () => {
    let view = renderStation();
    await flush(0);
    cur().serve(liveIds);

    type Sample = { timers: number; listeners: number; openSockets: number; queued: number };
    const samples: Sample[] = [];
    for (let i = 1; i <= 500; i++) {
      liveIds = [`o${i}`, `o${i + 1}`]; // fresh tickets every cycle: no set of seen ids may grow
      // A tap the gateway queues, on a ticket that leaves the board next cycle.
      await act(async () => {
        await useKDSStore.getState().bumpItem(`o${i}`, `o${i}-i1`, 'ready');
      });

      const mode = i % 4;
      if (mode === 1)
        openSocket.mockRejectedValueOnce(new Error('Request failed with status code 502'));
      if (mode === 2)
        boardAnswer = async () => Promise.reject(new Error('Request failed with status code 503'));
      if (mode === 3) act(() => void window.dispatchEvent(new Event('offline')));

      if (i % 50 === 0) {
        view.unmount();
        view = renderStation();
      } else {
        act(() => cur().close());
      }
      await flush(3000);
      if (mode === 1) await flush(6000); // the failed ticket doubled the next wait
      if (mode === 2) boardAnswer = async () => board(liveIds);
      if (mode === 3) act(() => void window.dispatchEvent(new Event('online')));
      await flush(0);

      const next = cur();
      expect(next.readyState, `cycle ${i}: no new socket was opened`).toBe(0);
      act(() => next.serve(liveIds));
      await flush(0);
      expect(useKDSStore.getState().wsConnected, `cycle ${i}`).toBe(true);

      const s: Sample = {
        timers: vi.getTimerCount(),
        listeners: liveListeners.size,
        openSockets: FakeWebSocket.instances.filter((w) => w.readyState !== 3).length,
        queued: Object.keys(useKDSStore.getState().queuedBumps).length,
      };
      samples.push(s);
      expect(useKDSStore.getState().orders).toHaveLength(2);
      // Same phase every cycle (just served), so the counts must not drift at all.
      if (i > 10) expect(s, `cycle ${i}`).toEqual(samples[9]);
    }

    const first = samples[9]!;
    expect(first.openSockets).toBe(1);
    expect(first.queued).toBeLessThanOrEqual(1);
    expect(maxBoardInFlight).toBe(1);
    const last = samples[499]!;
    // Measured numbers for the report.
    console.info(
      '[soak]',
      JSON.stringify({
        first,
        last,
        sockets: FakeWebSocket.instances.length,
        boardReads: getBoard.mock.calls.length,
      })
    );
  }, 300_000);
});
