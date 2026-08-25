import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket } from './useWebSocket';
import { useKDSStore } from '@/stores/kdsStore';
import { useAuthStore } from '@/stores/authStore';
import { buildWsUrl } from '@/utils/wsAuth';

/**
 * Minimal controllable fake of the browser WebSocket API — jsdom's own
 * WebSocket tries to actually connect over the network, which we don't want
 * in a unit test. Tests drive state transitions explicitly via
 * triggerOpen/triggerMessage/close.
 */
class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  triggerOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
  useKDSStore.setState({ wsConnected: false, isConnected: false } as Partial<
    ReturnType<typeof useKDSStore.getState>
  >);
  useAuthStore.setState({ token: 'test-token' } as Partial<
    ReturnType<typeof useAuthStore.getState>
  >);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useWebSocket', () => {
  it('connects with a bare URL — the token never touches the handshake query string', () => {
    // Default is message mode (utils/wsAuth): the credential goes in the post-connect
    // `auth` frame asserted below, not on a URL that proxies and browser history retain.
    renderHook(() => useWebSocket({ url: 'ws://x/ws' }));
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe('ws://x/ws');
    expect(ws.url).not.toContain('token');
  });

  it('marks both isConnected and wsConnected on open, and calls onOpen', () => {
    const onOpen = vi.fn();
    renderHook(() => useWebSocket({ url: 'ws://x/ws', onOpen }));
    const ws = FakeWebSocket.instances[0]!;

    act(() => ws.triggerOpen());

    expect(useKDSStore.getState().wsConnected).toBe(true);
    expect(useKDSStore.getState().isConnected).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('re-invokes onOpen on every reconnect (not just the first connect)', () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    renderHook(() =>
      useWebSocket({ url: 'ws://x/ws', onOpen, reconnectInterval: 1000, maxReconnectAttempts: 5 })
    );

    act(() => FakeWebSocket.instances[0]!.triggerOpen());
    expect(onOpen).toHaveBeenCalledTimes(1);

    act(() => FakeWebSocket.instances[0]!.close());
    act(() => vi.advanceTimersByTime(1500)); // first backoff window (1000ms +/-15% jitter)
    expect(FakeWebSocket.instances).toHaveLength(2);

    act(() => FakeWebSocket.instances[1]!.triggerOpen());
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('dispatches parsed messages as a kds:ws-message DOM CustomEvent', () => {
    const handler = vi.fn();
    window.addEventListener('kds:ws-message', handler);
    renderHook(() => useWebSocket({ url: 'ws://x/ws' }));
    const ws = FakeWebSocket.instances[0]!;

    act(() => ws.triggerMessage({ type: 'board:sync', payload: { ok: true } }));

    expect(handler).toHaveBeenCalledTimes(1);
    const event = handler.mock.calls[0]![0] as CustomEvent;
    expect(event.detail).toEqual({ type: 'board:sync', payload: { ok: true } });
    window.removeEventListener('kds:ws-message', handler);
  });

  it('clears wsConnected on close and schedules a reconnect (exponential backoff)', () => {
    vi.useFakeTimers();
    renderHook(() =>
      useWebSocket({ url: 'ws://x/ws', reconnectInterval: 1000, maxReconnectAttempts: 5 })
    );
    const first = FakeWebSocket.instances[0]!;
    act(() => first.triggerOpen());

    act(() => first.close());
    expect(useKDSStore.getState().wsConnected).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1); // no reconnect attempted synchronously

    act(() => vi.advanceTimersByTime(1200)); // first backoff ~1000ms (+/-15% jitter)
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("send() returns false and does not throw when the socket isn't open yet", () => {
    const { result } = renderHook(() => useWebSocket({ url: 'ws://x/ws' }));
    expect(result.current.send('board:subscribe', { a: 1 })).toBe(false);
  });

  it('send() writes a { type, payload } JSON envelope once open', () => {
    const { result } = renderHook(() => useWebSocket({ url: 'ws://x/ws' }));
    const ws = FakeWebSocket.instances[0]!;
    act(() => ws.triggerOpen());

    const ok = result.current.send('board:subscribe', { locationId: 'L', stationId: 'S' });

    expect(ok).toBe(true);
    // sent[0] is the post-connect auth frame (see utils/wsAuth).
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
      type: 'board:subscribe',
      payload: { locationId: 'L', stationId: 'S' },
    });
  });

  describe('token handling (utils/wsAuth)', () => {
    it('sends the token as a post-connect auth frame, before anything else', () => {
      renderHook(() => useWebSocket({ url: 'ws://x/ws' }));
      const ws = FakeWebSocket.instances[0]!;

      act(() => ws.triggerOpen());

      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0]!)).toEqual({ type: 'auth', payload: { token: 'test-token' } });
    });

    it('re-sends the auth frame on every reconnect', () => {
      vi.useFakeTimers();
      renderHook(() =>
        useWebSocket({ url: 'ws://x/ws', reconnectInterval: 1000, maxReconnectAttempts: 5 })
      );
      act(() => FakeWebSocket.instances[0]!.triggerOpen());
      act(() => FakeWebSocket.instances[0]!.close());
      act(() => vi.advanceTimersByTime(1500));

      const reconnected = FakeWebSocket.instances[1]!;
      act(() => reconnected.triggerOpen());

      expect(JSON.parse(reconnected.sent[0]!)).toMatchObject({ type: 'auth' });
    });

    it('sends no auth frame and no query token when the user is logged out', () => {
      useAuthStore.setState({ token: null } as Partial<ReturnType<typeof useAuthStore.getState>>);
      renderHook(() => useWebSocket({ url: 'ws://x/ws' }));
      const ws = FakeWebSocket.instances[0]!;

      act(() => ws.triggerOpen());

      expect(ws.url).toBe('ws://x/ws');
      expect(ws.sent).toHaveLength(0);
    });

    it('buildWsUrl keeps the token off the URL entirely in message mode', () => {
      // Message mode is now the default; `query` survives only as the rollback lever for a
      // cloud-api older than KdsGateway's auth-frame support. See utils/wsAuth.
      expect(buildWsUrl('ws://x/ws', 'test-token', 'message')).toBe('ws://x/ws');
      expect(buildWsUrl('ws://x/ws', 'test-token', 'query')).toBe('ws://x/ws?token=test-token');
      // A token with URL-hostile characters must not corrupt the handshake URL.
      expect(buildWsUrl('ws://x/ws', 'a+b/c=', 'query')).toBe('ws://x/ws?token=a%2Bb%2Fc%3D');
      // An existing query string is appended to, not clobbered.
      expect(buildWsUrl('ws://x/ws?v=2', 't', 'query')).toBe('ws://x/ws?v=2&token=t');
    });
  });
});
