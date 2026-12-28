/** @author Ald1n <https://ald1n.com> */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { setLang } from '@/i18n';
import { phaseOf, useGuestRequestStore, type GuestRequestType } from './guestRequests';

const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;

function httpError(status: number, data: Record<string, unknown> = {}) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });
}

const TYPES: GuestRequestType[] = ['call_waiter', 'request_bill'];

// Every way a tap can fail to reach the waiter. None may look like "sent" (open) to the guest.
const FAILURES: Array<[string, () => Error]> = [
  ['no connection', () => new AxiosError('Network Error', 'ERR_NETWORK')],
  ['402 licence', () => httpError(402, { code: 'licence_blocked' })],
  ['403 module off', () => httpError(403, { message: "Module 'guest_requests' is not enabled" })],
  ['423 locked', () => httpError(423)],
  ['429 too many', () => httpError(429, { retryAfterSeconds: 30 })],
  ['500', () => httpError(500)],
  ['503', () => httpError(503)],
];

describe.each(TYPES)('guest request %s: never a false "sent"', (type) => {
  beforeEach(() => {
    post.mockReset();
    setLang('sr');
    useGuestRequestStore.getState().reset();
    useSessionStore.setState({
      session: { accessToken: 't', tenantId: 'ten', locationId: 'loc', tableId: 'tab' },
    } as never);
  });

  it.each(FAILURES)('%s: no open row, button back to idle, one request only', async (_n, fail) => {
    post.mockRejectedValue(fail());
    await useGuestRequestStore.getState().send(type);

    const s = useGuestRequestStore.getState();
    expect(s.latest[type]).toBeUndefined();
    expect(phaseOf(s, type)).toBe('idle');
    expect(s.sending[type]).toBe(false);
    // No background retry: only the guest's next tap can send again.
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(FAILURES.filter(([n]) => !n.startsWith('429')))(
    '%s: the guest is told, in words, that it did not go through',
    async (_n, fail) => {
      post.mockRejectedValue(fail());
      await useGuestRequestStore.getState().send(type);
      const key = useGuestRequestStore.getState().errorKeys[type];
      expect(key).toBeDefined();
      expect(useGuestRequestStore.getState().errors[type]).toBeTruthy();
    }
  );

  it('429 sets a cooldown instead of an error or an open row', async () => {
    post.mockRejectedValue(httpError(429, { retryAfterSeconds: 30 }));
    await useGuestRequestStore.getState().send(type);
    expect(useGuestRequestStore.getState().cooldownUntil[type]).toBeGreaterThan(Date.now());
    expect(useGuestRequestStore.getState().latest[type]).toBeUndefined();
  });

  it('double tap while the first is in flight: ONE request, one row', async () => {
    let release!: (v: unknown) => void;
    post.mockImplementation(() => new Promise((r) => (release = r)));
    const first = useGuestRequestStore.getState().send(type);
    const second = useGuestRequestStore.getState().send(type);
    await second; // the guarded tap returns at once
    release({
      id: 'r1',
      type,
      status: 'open',
      createdAt: '2026-12-28T10:00:00Z',
      acknowledgedAt: null,
    });
    await first;
    expect(post).toHaveBeenCalledTimes(1);
    expect(phaseOf(useGuestRequestStore.getState(), type)).toBe('open');
  });

  it('after a failure the next tap sends again (and only then)', async () => {
    post.mockRejectedValueOnce(httpError(503));
    await useGuestRequestStore.getState().send(type);
    post.mockResolvedValueOnce({
      id: 'r1',
      type,
      status: 'open',
      createdAt: '2026-12-28T10:00:00Z',
      acknowledgedAt: null,
    });
    await useGuestRequestStore.getState().send(type);
    expect(post).toHaveBeenCalledTimes(2);
    expect(phaseOf(useGuestRequestStore.getState(), type)).toBe('open');
    expect(useGuestRequestStore.getState().errors[type]).toBeUndefined();
  });
});
