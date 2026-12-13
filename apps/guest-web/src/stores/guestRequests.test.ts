import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { setLang } from '@/i18n';
import {
  buttonLabel,
  hasOpenRequest,
  phaseOf,
  useGuestRequestStore,
} from './guestRequests';

const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;
const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;

function httpError(status: number) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

const row = (over: Record<string, unknown>) => ({
  id: 'r1',
  type: 'call_waiter',
  status: 'open',
  createdAt: '2026-09-26T10:00:00Z',
  acknowledgedAt: null,
  ...over,
});

describe('guest request store', () => {
  beforeEach(() => {
    setLang('sr');
    useGuestRequestStore.getState().reset();
    post.mockReset();
    get.mockReset();
  });

  it('idle -> open after a successful tap, with the per-type labels', async () => {
    post.mockResolvedValue(row({}));
    expect(
      buttonLabel('call_waiter', phaseOf(useGuestRequestStore.getState(), 'call_waiter'))
    ).toBe('Pozovi konobara');
    await useGuestRequestStore.getState().send('call_waiter');
    const s = useGuestRequestStore.getState();
    expect(post).toHaveBeenCalledWith('/guest/requests', { type: 'call_waiter' });
    expect(phaseOf(s, 'call_waiter')).toBe('open');
    expect(buttonLabel('call_waiter', 'open')).toBe('Konobar je pozvan');
    expect(buttonLabel('request_bill', 'open')).toBe('Račun je zatražen');
    expect(phaseOf(s, 'request_bill')).toBe('idle');
    expect(hasOpenRequest(s)).toBe(true);
  });

  it('refresh picks the newest row per type and shows "Konobar dolazi" when acknowledged', async () => {
    get.mockResolvedValue([
      row({
        id: 'new',
        status: 'acknowledged',
        acknowledgedAt: '2026-09-26T10:05:00Z',
        createdAt: '2026-09-26T10:04:00Z',
      }),
      row({
        id: 'old',
        status: 'acknowledged',
        createdAt: '2026-09-26T09:00:00Z',
        acknowledgedAt: '2026-09-26T09:01:00Z',
      }),
    ]);
    await useGuestRequestStore.getState().refresh();
    const s = useGuestRequestStore.getState();
    expect(s.latest.call_waiter?.id).toBe('new');
    expect(phaseOf(s, 'call_waiter')).toBe('acknowledged');
    expect(buttonLabel('call_waiter', 'acknowledged')).toBe('Konobar dolazi');
    expect(hasOpenRequest(s)).toBe(false);
  });

  it('a network or 5xx failure shows the retry message and leaves the button usable', async () => {
    post.mockRejectedValueOnce(httpError(503));
    await useGuestRequestStore.getState().send('request_bill');
    const s = useGuestRequestStore.getState();
    expect(s.errors.request_bill).toBe('Nije uspelo — pokušajte ponovo');
    expect(phaseOf(s, 'request_bill')).toBe('idle');

    post.mockResolvedValueOnce(row({ type: 'request_bill' }));
    await useGuestRequestStore.getState().send('request_bill');
    expect(useGuestRequestStore.getState().errors.request_bill).toBeUndefined();
  });

  it('an expired guest token (401) clears the session so the re-scan screen shows', async () => {
    useSessionStore.getState().setSession({ accessToken: 'x' } as never);
    post.mockRejectedValueOnce(httpError(401));
    await useGuestRequestStore.getState().send('call_waiter');
    expect(useSessionStore.getState().session).toBeNull();
  });

  it('a failed refresh keeps the last known state', async () => {
    post.mockResolvedValue(row({}));
    await useGuestRequestStore.getState().send('call_waiter');
    get.mockRejectedValueOnce(httpError(502));
    await useGuestRequestStore.getState().refresh();
    expect(phaseOf(useGuestRequestStore.getState(), 'call_waiter')).toBe('open');
  });
});
