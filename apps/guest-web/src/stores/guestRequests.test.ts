import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { setLang } from '@/i18n';
import { buttonLabel, hasOpenRequest, phaseOf, useGuestRequestStore } from './guestRequests';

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
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    setLang('sr');
    useGuestRequestStore.getState().reset();
    post.mockReset();
    get.mockReset();
  });

  it.each([
    ['call_waiter', 'sr', 'Poziv konobara trenutno nije dostupan. Obratite se osoblju.'],
    ['call_waiter', 'en', 'Calling the waiter is not available right now. Please ask the staff.'],
    [
      'call_waiter',
      'de',
      'Den Kellner zu rufen ist derzeit nicht möglich. Bitte wenden Sie sich an das Personal.',
    ],
    ['request_bill', 'sr', 'Traženje računa trenutno nije dostupno. Obratite se osoblju.'],
    ['request_bill', 'en', 'Requesting the bill is not available right now. Please ask the staff.'],
    [
      'request_bill',
      'de',
      'Die Rechnung anzufordern ist derzeit nicht möglich. Bitte wenden Sie sich an das Personal.',
    ],
  ] as const)('a locked licence (402) on %s says so, in %s', async (type, lang, text) => {
    setLang(lang);
    post.mockRejectedValue(
      new AxiosError('x', 'ERR', undefined, undefined, {
        status: 402,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { code: 'licence_blocked', reason: 'suspended' },
      })
    );
    await useGuestRequestStore.getState().send(type);
    const s = useGuestRequestStore.getState();
    expect(s.errorKeys[type]).toBe(
      type === 'call_waiter' ? 'unavailable.callWaiter' : 'unavailable.requestBill'
    );
    expect(s.errors[type]).toBe(text);
    // A bill request must never claim the waiter call is unavailable, and vice versa.
    expect(s.errors[type]).not.toMatch(
      type === 'request_bill' ? /konobar|waiter|Kellner/i : /račun|bill|Rechnung/i
    );
    expect(s.latest[type]).toBeUndefined();
    expect(JSON.stringify(s.errors)).not.toMatch(/licen|subscription|pretplat/i);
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

  it('closed row: buttons are idle again and the guest sees the closed message once', async () => {
    post.mockResolvedValue(row({}));
    await useGuestRequestStore.getState().send('call_waiter');
    get.mockResolvedValue([
      row({ status: 'closed', closedAt: '2026-09-26T10:08:00Z', closedReason: 'done' }),
    ]);
    await useGuestRequestStore.getState().refresh();
    const s = useGuestRequestStore.getState();
    expect(phaseOf(s, 'call_waiter')).toBe('idle');
    expect(hasOpenRequest(s)).toBe(false);
    expect(s.errors.call_waiter).toBe('Zahtev je zatvoren');
    expect(s.errors.request_bill).toBeUndefined();
  });

  it('a closed row seen on first load shows buttons but no closed message', async () => {
    get.mockResolvedValue([row({ status: 'closed', closedReason: 'expired' })]);
    await useGuestRequestStore.getState().refresh();
    const s = useGuestRequestStore.getState();
    expect(phaseOf(s, 'call_waiter')).toBe('idle');
    expect(s.errors.call_waiter).toBeUndefined();
  });

  it('429 sets a cooldown from retryAfterSeconds and never becomes open', async () => {
    const err = httpError(429);
    (err.response as { data: unknown }).data = { statusCode: 429, retryAfterSeconds: 42 };
    post.mockRejectedValueOnce(err);
    const before = Date.now();
    await useGuestRequestStore.getState().send('call_waiter');
    const s = useGuestRequestStore.getState();
    expect(phaseOf(s, 'call_waiter')).toBe('idle');
    expect(s.latest.call_waiter).toBeUndefined();
    expect(s.errors.call_waiter).toBeUndefined();
    expect(s.cooldownUntil.call_waiter).toBeGreaterThanOrEqual(before + 42_000);
    expect(s.cooldownUntil.call_waiter).toBeLessThan(before + 43_000);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('429 without a usable retryAfterSeconds falls back to 60 s', async () => {
    post.mockRejectedValueOnce(httpError(429));
    const before = Date.now();
    await useGuestRequestStore.getState().send('call_waiter');
    expect(useGuestRequestStore.getState().cooldownUntil.call_waiter).toBeGreaterThanOrEqual(
      before + 60_000
    );
  });

  it('offline (navigator.onLine false) shows the offline message, not the server one', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    post.mockRejectedValueOnce(httpError(503));
    await useGuestRequestStore.getState().send('call_waiter');
    expect(useGuestRequestStore.getState().errors.call_waiter).toBe(
      'Nema veze sa internetom, konobar nije pozvan'
    );
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('a dropped network (no response) shows the offline message even when onLine is true', async () => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
    await useGuestRequestStore.getState().send('call_waiter');
    const s = useGuestRequestStore.getState();
    expect(s.errors.call_waiter).toBe('Nema veze sa internetom, konobar nije pozvan');
    expect(phaseOf(s, 'call_waiter')).toBe('idle');
  });
});
