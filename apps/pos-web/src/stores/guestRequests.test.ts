import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import { useNotificationStore } from './notifications';
import {
  announceGuestRequest,
  guestRequestMessage,
  openRequestsSorted,
  useGuestRequestsStore,
  type GuestRequest,
} from './guestRequests';

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;

const req = (id: string, over: Partial<GuestRequest> = {}): GuestRequest => ({
  id,
  locationId: 'loc-1',
  tableId: `tb-${id}`,
  tableLabel: 'Sto 4',
  type: 'call_waiter',
  status: 'open',
  createdAt: '2026-09-26T10:00:00Z',
  ...over,
});

function httpError(status: number) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

describe('guest requests store (pos-web)', () => {
  beforeEach(() => {
    useGuestRequestsStore.getState().reset();
    useNotificationStore.setState({ toasts: [] });
    get.mockReset();
    post.mockReset();
  });

  it('formats the toast text per type', () => {
    expect(guestRequestMessage(req('a', { type: 'request_bill' }))).toBe('Sto 4 — traži račun');
    expect(guestRequestMessage(req('a'))).toBe('Sto 4 — poziva konobara');
  });

  it('announces a pushed request once, even if pushed twice or seen again by refresh', () => {
    const s = useGuestRequestsStore.getState();
    expect(s.receiveCreated(req('a'))).toBe(true);
    expect(useGuestRequestsStore.getState().receiveCreated(req('a'))).toBe(false);
    expect(useGuestRequestsStore.getState().applySnapshot([req('a')], Date.now())).toEqual([]);
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['a']);
  });

  it('refresh announces requests the socket missed and drops ones no longer open', () => {
    useGuestRequestsStore.getState().receiveCreated(req('gone'));
    const started = Date.now() + 1; // "gone" was received before this refresh started
    const fresh = useGuestRequestsStore.getState().applySnapshot([req('missed')], started);
    expect(fresh.map((r) => r.id)).toEqual(['missed']);
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['missed']);
  });

  it('snapshot does not resurrect a request acknowledged while the refresh was in flight', () => {
    const started = Date.now();
    useGuestRequestsStore.getState().receiveCreated(req('a'));
    useGuestRequestsStore.getState().receiveAcknowledged('a');
    useGuestRequestsStore.getState().applySnapshot([req('a')], started);
    expect(useGuestRequestsStore.getState().open).toEqual({});
  });

  it('snapshot keeps a request pushed after the refresh started', () => {
    const started = Date.now() - 1;
    useGuestRequestsStore.getState().receiveCreated(req('late'));
    useGuestRequestsStore.getState().applySnapshot([], started);
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['late']);
  });

  it('refresh() calls the location-scoped endpoint', async () => {
    get.mockResolvedValue([req('a')]);
    const fresh = await useGuestRequestsStore.getState().refresh('loc-1');
    expect(get).toHaveBeenCalledWith('/guest-requests', {
      params: { locationId: 'loc-1', status: 'open' },
    });
    expect(fresh.map((r) => r.id)).toEqual(['a']);
  });

  it('acknowledge success and 409 both drop the badge; other failures keep it', async () => {
    useGuestRequestsStore.getState().receiveCreated(req('a'));
    useGuestRequestsStore.getState().receiveCreated(req('b'));
    useGuestRequestsStore.getState().receiveCreated(req('c'));
    post.mockResolvedValueOnce({});
    expect(await useGuestRequestsStore.getState().acknowledge('a')).toBe('acknowledged');
    post.mockRejectedValueOnce(httpError(409));
    expect(await useGuestRequestsStore.getState().acknowledge('b')).toBe('already-taken');
    post.mockRejectedValueOnce(httpError(503));
    expect(await useGuestRequestsStore.getState().acknowledge('c')).toBe('failed');
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['c']);
    expect(post).toHaveBeenCalledWith('/guest-requests/a/acknowledge');
  });

  it('a request missing from a later snapshot is closed and its toast retracted', () => {
    const r = req('gone');
    useGuestRequestsStore.getState().receiveCreated(r);
    announceGuestRequest(r);
    useGuestRequestsStore.getState().applySnapshot([], Date.now() + 1);
    expect(useNotificationStore.getState().toasts).toEqual([]);
    // A late WS push of the same request must not bring it back.
    expect(useGuestRequestsStore.getState().receiveCreated(r)).toBe(false);
    expect(useGuestRequestsStore.getState().open).toEqual({});
  });

  it('the announce toast stays up and reports a failed acknowledge instead of vanishing', async () => {
    vi.useFakeTimers();
    try {
      const r = req('a');
      useGuestRequestsStore.getState().receiveCreated(r);
      announceGuestRequest(r);
      vi.advanceTimersByTime(60_000);
      const [toast] = useNotificationStore.getState().toasts;
      expect(toast?.message).toBe('Sto 4 — poziva konobara');
      post.mockRejectedValueOnce(httpError(503));
      expect(await toast.action!.run()).toBe('failed');
      expect(useNotificationStore.getState().toasts).toHaveLength(1);
      post.mockResolvedValueOnce({});
      expect(await toast.action!.run()).toBe('acknowledged');
      expect(useNotificationStore.getState().toasts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('openRequestsSorted lists oldest first', () => {
    const list = openRequestsSorted({
      n: req('n', { createdAt: '2026-09-26T10:05:00Z' }),
      o: req('o', { createdAt: '2026-09-26T10:01:00Z' }),
    });
    expect(list.map((r) => r.id)).toEqual(['o', 'n']);
  });
});
