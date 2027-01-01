import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKDSStore } from '@/stores/kdsStore';
import { openAuthenticatedWebSocket, openLocalWebSocket } from '@/utils/wsAuth';
import { servedByGateway } from '@/utils/gatewayMode';
import { fetchWsTicket } from '@/utils/sessionAuth';
import { LOCAL_CLOUD_RETRY_MS, useWebSocket } from './useWebSocket';

vi.mock('@/utils/wsAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/wsAuth')>();
  return { ...actual, openAuthenticatedWebSocket: vi.fn(), openLocalWebSocket: vi.fn() };
});
vi.mock('@/utils/gatewayMode', () => ({ servedByGateway: vi.fn(() => false) }));
vi.mock('@/utils/sessionAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/sessionAuth')>()),
  fetchWsTicket: vi.fn(),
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

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

const openSocket = vi.mocked(openAuthenticatedWebSocket);

beforeEach(() => {
  vi.useRealTimers();
  FakeWebSocket.instances = [];
  openSocket.mockReset();
  openSocket.mockImplementation(async (url) => {
    const ticket = `ticket-${openSocket.mock.calls.length}`;
    return { socket: new FakeWebSocket(url) as unknown as WebSocket, ticket };
  });
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
  useKDSStore.setState({ wsConnected: false, isConnected: false } as Partial<
    ReturnType<typeof useKDSStore.getState>
  >);
});

describe('useWebSocket on the gateway local socket (T-044)', () => {
  const localSocket = vi.mocked(openLocalWebSocket);

  beforeEach(() => {
    vi.mocked(servedByGateway).mockReturnValue(true);
    vi.mocked(fetchWsTicket).mockReset();
    localSocket.mockReset();
    localSocket.mockImplementation(async (url) => ({
      socket: new FakeWebSocket(url.replace('/ws/kds', '/ws/kds-local')) as unknown as WebSocket,
      ticket: 'gw-ticket',
    }));
    useKDSStore.setState({ wsLocal: false } as never);
  });

  afterEach(() => {
    vi.mocked(servedByGateway).mockReturnValue(false);
  });

  it('a lost cloud link opens the local socket; wsLocal only after its first frame', async () => {
    openSocket.mockRejectedValue(new TypeError('Failed to fetch'));
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds' }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(FakeWebSocket.instances[0]!.url).toBe('ws://app/ws/kds-local');
    act(() => FakeWebSocket.instances[0]!.open());
    expect(useKDSStore.getState().wsLocal).toBe(false);
    expect(useKDSStore.getState().wsConnected).toBe(false);
    act(() =>
      FakeWebSocket.instances[0]!.onmessage?.({ data: '{"type":"board:sync"}' } as MessageEvent)
    );
    expect(useKDSStore.getState().wsLocal).toBe(true);
    expect(useKDSStore.getState().wsConnected).toBe(true);
  });

  it('a failure that is not a lost link does not fall back to the local socket', async () => {
    openSocket.mockRejectedValue({ response: { status: 403, data: {} } });
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 60_000 }));
    await act(async () => Promise.resolve());
    expect(localSocket).not.toHaveBeenCalled();
  });

  it('without a gateway there is no local socket either', async () => {
    vi.mocked(servedByGateway).mockReturnValue(false);
    openSocket.mockRejectedValue(new TypeError('Failed to fetch'));
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 60_000 }));
    await act(async () => Promise.resolve());
    expect(localSocket).not.toHaveBeenCalled();
  });

  it.each([
    ['403', { response: { status: 403, data: {} } }],
    ['423', { response: { status: 423, data: {} } }],
    [
      'TERMINAL_PENDING',
      { response: { status: 503, data: { error: { code: 'TERMINAL_PENDING' } } } },
    ],
  ])(
    'a %s answer on the 30 s probe leaves the local socket and drops the live flags',
    async (_n, refusal) => {
      vi.useFakeTimers();
      openSocket.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      openSocket.mockRejectedValue(refusal);
      vi.mocked(fetchWsTicket).mockRejectedValue(refusal);
      renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 60_000 }));
      await act(async () => Promise.resolve());
      act(() => FakeWebSocket.instances[0]!.open());
      act(() =>
        FakeWebSocket.instances[0]!.onmessage?.({ data: '{"type":"board:sync"}' } as MessageEvent)
      );
      expect(useKDSStore.getState().wsLocal).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LOCAL_CLOUD_RETRY_MS);
      });
      expect(useKDSStore.getState().wsLocal).toBe(false);
      expect(useKDSStore.getState().wsConnected).toBe(false);
      expect(FakeWebSocket.instances[0]!.readyState).toBe(3);
      expect(localSocket).toHaveBeenCalledTimes(1); // the refusal did not fall back to local again
    }
  );

  it('tries the cloud every 30 s and moves over once a ticket comes back', async () => {
    vi.useFakeTimers();
    openSocket.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.mocked(fetchWsTicket).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.mocked(fetchWsTicket).mockResolvedValue('cloud-ticket');
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds' }));
    await act(async () => Promise.resolve());
    act(() => FakeWebSocket.instances[0]!.open());
    act(() =>
      FakeWebSocket.instances[0]!.onmessage?.({ data: '{"type":"board:sync"}' } as MessageEvent)
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCAL_CLOUD_RETRY_MS);
    });
    // First probe failed: still on the local socket, no new socket yet.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(useKDSStore.getState().wsLocal).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCAL_CLOUD_RETRY_MS);
    });
    // Second probe worked: the cloud socket is opened.
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.url).toBe('ws://app/ws/kds');
    // The local socket is gone: the header must not keep claiming it is live.
    expect(useKDSStore.getState().wsLocal).toBe(false);
    expect(useKDSStore.getState().wsConnected).toBe(false);
  });
});

describe('useWebSocket', () => {
  it('fetches a ticket, authenticates first, then invokes the subscription callback', async () => {
    const onOpen = vi.fn();
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', onOpen }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    act(() => FakeWebSocket.instances[0]!.open());

    expect(openSocket).toHaveBeenCalledTimes(1);
    expect(JSON.parse(FakeWebSocket.instances[0]!.sent[0]!)).toEqual({
      type: 'auth',
      payload: { token: 'ticket-1' },
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('reconnects after a proxy replacement with a fresh ticket', async () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    renderHook(() =>
      useWebSocket({
        url: 'ws://app/ws/kds',
        onOpen,
        reconnectInterval: 1000,
      })
    );
    await act(async () => Promise.resolve());
    act(() => FakeWebSocket.instances[0]!.open());
    act(() => FakeWebSocket.instances[0]!.close());
    await act(async () => {
      vi.advanceTimersByTime(1200);
      await Promise.resolve();
    });

    expect(openSocket).toHaveBeenCalledTimes(2);
    act(() => FakeWebSocket.instances[1]!.open());
    expect(JSON.parse(FakeWebSocket.instances[1]!.sent[0]!)).toMatchObject({
      payload: { token: 'ticket-2' },
    });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('applies reconnect backoff to ticket-fetch failures', async () => {
    vi.useFakeTimers();
    openSocket.mockRejectedValueOnce(new Error('ticket service unavailable'));
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 }));
    await act(async () => Promise.resolve());
    expect(FakeWebSocket.instances).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(1200);
      await Promise.resolve();
    });
    expect(openSocket).toHaveBeenCalledTimes(2);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('shows connected only after the cloud answers, not on the gateway open', async () => {
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds' }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;

    act(() => socket.open());
    expect(useKDSStore.getState().wsConnected).toBe(false);
    expect(useKDSStore.getState().isConnected).toBe(false);

    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({ type: 'board:sync', payload: { tickets: [] } }),
      } as MessageEvent)
    );
    expect(useKDSStore.getState().wsConnected).toBe(true);
    expect(useKDSStore.getState().isConnected).toBe(true);

    act(() => socket.close());
    expect(useKDSStore.getState().wsConnected).toBe(false);
  });

  it('keeps retrying with a capped backoff for as long as the screen is open', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter
    openSocket.mockRejectedValue(new Error('gateway unreachable'));
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 }));
    await act(async () => Promise.resolve());
    expect(openSocket).toHaveBeenCalledTimes(1);

    // Far past the old 10-attempt limit: 1, 2, 4, 8, 16 s, then 30 s every time.
    for (let attempt = 1; attempt <= 20; attempt++) {
      const delay = Math.min(1000 * 2 ** (attempt - 1), 30_000);
      await act(async () => {
        vi.advanceTimersByTime(delay - 1);
        await Promise.resolve();
      });
      expect(openSocket).toHaveBeenCalledTimes(attempt);
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
      });
      expect(openSocket).toHaveBeenCalledTimes(attempt + 1);
    }
    vi.mocked(Math.random).mockRestore();
  });

  it('resets the backoff to the base interval after the cloud answers', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 }));
    await act(async () => Promise.resolve());
    // Three dead-on-arrival sockets: waits of 1 s, 2 s, 4 s.
    for (let attempt = 0; attempt < 3; attempt++) {
      const socket = FakeWebSocket.instances[attempt]!;
      act(() => socket.open());
      act(() => socket.close());
      await act(async () => {
        vi.advanceTimersByTime(1000 * 2 ** attempt);
        await Promise.resolve();
      });
    }
    expect(FakeWebSocket.instances).toHaveLength(4);
    const live = FakeWebSocket.instances[3]!;
    act(() => live.open());
    act(() => live.onmessage?.({ data: '{"type":"board:sync","payload":{}}' } as MessageEvent));
    expect(useKDSStore.getState().wsConnected).toBe(true);
    act(() => live.close());
    await act(async () => {
      vi.advanceTimersByTime(999);
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(4);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(5); // 1 s again, not 8 s
    vi.mocked(Math.random).mockRestore();
  });

  it('does not reset the backoff when a socket opens and closes before the cloud answers', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 }));
    await act(async () => Promise.resolve());
    for (let attempt = 0; attempt < 4; attempt++) {
      const socket = FakeWebSocket.instances[attempt]!;
      act(() => socket.open());
      act(() => socket.close());
      await act(async () => {
        vi.advanceTimersByTime(1000 * 2 ** attempt);
        await Promise.resolve();
      });
    }
    // The fourth wait was 8 s: the dead-on-arrival sockets were not counted as successes.
    expect(FakeWebSocket.instances).toHaveLength(5);
    const fifth = FakeWebSocket.instances[4]!;
    act(() => fifth.open());
    act(() => fifth.close());
    await act(async () => {
      vi.advanceTimersByTime(15_999);
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(5);
    vi.mocked(Math.random).mockRestore();
  });

  it('does not reconnect or leave timers behind after unmount', async () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() =>
      useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 })
    );
    await act(async () => Promise.resolve());
    act(() => FakeWebSocket.instances[0]!.open());
    unmount(); // closes the socket, whose onclose must not schedule a reconnect
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(openSocket).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending reconnect timer on unmount', async () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() =>
      useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 })
    );
    await act(async () => Promise.resolve());
    act(() => FakeWebSocket.instances[0]!.open());
    act(() => FakeWebSocket.instances[0]!.close()); // schedules the reconnect
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a socket whose ticket fetch finishes after the hook was unmounted', async () => {
    let resolveTicket!: (v: { socket: WebSocket; ticket: string }) => void;
    openSocket.mockImplementationOnce(
      () => new Promise((resolve) => (resolveTicket = resolve as typeof resolveTicket))
    );
    const { unmount } = renderHook(() => useWebSocket({ url: 'ws://app/ws/kds' }));
    unmount();
    const late = new FakeWebSocket('ws://app/ws/kds');
    resolveTicket({ socket: late as unknown as WebSocket, ticket: 't' });
    await waitFor(() => expect(late.readyState).toBe(3));
  });

  it('closes the orphaned socket when a remount races an in-flight ticket fetch', async () => {
    // StrictMode / fast station switch: cleanup + re-run while the first ticket is pending.
    // The stale fetch must not install a second live socket next to the new one.
    const resolvers: Array<(v: { socket: WebSocket; ticket: string }) => void> = [];
    openSocket.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve as (typeof resolvers)[number]))
    );
    const { rerender, unmount } = renderHook(
      ({ url }) => useWebSocket({ url, reconnectInterval: 1000 }),
      { initialProps: { url: 'ws://app/a' } }
    );
    rerender({ url: 'ws://app/b' }); // new url => cleanup of the first effect, new connect()
    expect(resolvers).toHaveLength(2);

    const stale = new FakeWebSocket('ws://app/a');
    const fresh = new FakeWebSocket('ws://app/b');
    resolvers[1]!({ socket: fresh as unknown as WebSocket, ticket: 't2' });
    await waitFor(() => expect(fresh.onopen).not.toBeNull());
    resolvers[0]!({ socket: stale as unknown as WebSocket, ticket: 't1' });

    await waitFor(() => expect(stale.readyState).toBe(3));
    expect(fresh.readyState).not.toBe(3);
    unmount();
  });

  it('a close event that lands after a remount does not mark the new socket down', async () => {
    const cloud = { data: '{"type":"board:sync","payload":{}}' } as MessageEvent;
    const first = renderHook(() => useWebSocket({ url: 'ws://app/ws/kds' }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const old = FakeWebSocket.instances[0]!;
    act(() => {
      old.open();
      old.onmessage?.(cloud);
    });
    // A browser fires `close` only after the closing handshake; on a dying link that is late.
    old.close = () => {
      old.readyState = 2;
    };
    first.unmount();
    expect(useKDSStore.getState().wsConnected).toBe(false); // no socket is left

    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds' }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const fresh = FakeWebSocket.instances[1]!;
    act(() => {
      fresh.open();
      fresh.onmessage?.(cloud);
    });
    act(() => old.onclose?.());
    expect(useKDSStore.getState().wsConnected).toBe(true);
  });

  it('guards duplicate close triggers from issuing concurrent ticket fetches', async () => {
    vi.useFakeTimers();
    renderHook(() => useWebSocket({ url: 'ws://app/ws/kds', reconnectInterval: 1000 }));
    await act(async () => Promise.resolve());
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() => {
      socket.close();
      socket.close();
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
      await Promise.resolve();
    });
    expect(openSocket).toHaveBeenCalledTimes(2);
  });
});
