import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const startPage = vi.hoisted(() => ({
  goToStartPage: vi.fn(),
  buildHandbackUrl: vi.fn(() => null as string | null),
}));
vi.mock('@/utils/startPage', () => startPage);

import { APPROVAL_MESSAGES, REQUEST_KEY, useApprovalRequest } from './useApprovalRequest';
import { usePairingStore } from '@/stores/pairingStore';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-10-28T10:00:00.000Z');
const SECRET = 's'.repeat(64);
const IN_TEN_MINUTES = new Date(NOW.getTime() + 10 * 60_000).toISOString();

type Answer = { status: number; body: unknown } | 'hang' | (() => Promise<Answer>);
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

let calls: Call[];
let createAnswers: Answer[];
let pollAnswers: Answer[];
let host: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useApprovalRequest>;

/** The gateway, as far as the hook sees it: the request routes from Task 1. */
function installFetch() {
  calls = [];
  const fetchMock = vi.fn(async (input: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({
      url: String(input),
      method,
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body as string | undefined,
    });
    const queue = method === 'POST' ? createAnswers : pollAnswers;
    let answer = queue.length > 1 ? queue.shift()! : queue[0];
    if (!answer) throw new TypeError('Failed to fetch');
    if (answer === 'hang') {
      // Never answers; only the caller's abort ends it, as fetch does.
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        );
      });
    }
    if (typeof answer === 'function') answer = await answer();
    if (typeof answer !== 'object') throw new TypeError('Failed to fetch');
    return {
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      json: async () => answer.body,
    } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
}

function created(over: Record<string, unknown> = {}): Answer {
  return {
    status: 201,
    body: {
      requestId: 'req-1',
      secret: SECRET,
      verificationCode: '482173',
      suggestedName: 'Kuhinja 2',
      expiresAt: IN_TEN_MINUTES,
      ...over,
    },
  };
}

function pending(code = '482173'): Answer {
  return {
    status: 200,
    body: { status: 'pending', verificationCode: code, expiresAt: IN_TEN_MINUTES },
  };
}

function approvedBody() {
  return {
    status: 'approved',
    device: {
      id: 'dev-9',
      siteId: 'site-1',
      name: 'Kuhinja 2',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '',
      updatedAt: '',
    },
    credential: 'c'.repeat(64),
    deviceType: 'kds',
    kitchenStationId: 'station-3',
    locatorToken: 'locator-9',
  };
}

function Probe() {
  latest = useApprovalRequest('kds');
  return null;
}

async function mount() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/pairing']}>
        <Routes>
          <Route path="/pairing" element={<Probe />} />
          <Route path="/dashboard" element={<div id="home">HOME</div>} />
        </Routes>
      </MemoryRouter>
    );
  });
  await flush();
}

async function unmount() {
  await act(async () => root.unmount());
  root = createRoot(host);
}

/** Lets pending fetch promises settle without moving the clock. */
async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function tick(ms = 2000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const posts = () => calls.filter((c) => c.method === 'POST');
const polls = () => calls.filter((c) => c.method === 'GET');

function store(value: unknown) {
  localStorage.setItem(REQUEST_KEY, JSON.stringify(value));
}

describe('useApprovalRequest (kitchen screen)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    localStorage.clear();
    createAnswers = [created()];
    pollAnswers = [pending()];
    installFetch();
    startPage.goToStartPage.mockReset();
    startPage.buildHandbackUrl.mockReset().mockReturnValue(null);
    usePairingStore.setState({
      isSubmitting: false,
      errorKind: null,
      error: null,
      retryAfterSeconds: null,
    });
    useAuthStore.setState({ isAuthenticated: false, isLoading: false });
    useSettingsStore.setState({ kitchenStationId: null, locationId: '' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('the storage key is the kitchen screen’s own (it shares the origin with the till)', () => {
    expect(REQUEST_KEY).toBe('kds_pairing_request');
  });

  it('mount creates one request for a kitchen screen and shows its code', async () => {
    await mount();

    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.url).toBe('/api/pairing/requests');
    expect(JSON.parse(posts()[0]!.body!)).toEqual({ deviceType: 'kds' });
    expect(latest.state).toBe('waiting');
    expect(latest.verificationCode).toBe('482173');
    expect(JSON.parse(localStorage.getItem(REQUEST_KEY)!)).toEqual({
      requestId: 'req-1',
      secret: SECRET,
      expiresAt: IN_TEN_MINUTES,
    });
  });

  it('polls every 2 s with the secret in a header, never in the address', async () => {
    await mount();
    expect(polls()).toHaveLength(0);

    await tick(1999);
    expect(polls()).toHaveLength(0);
    await tick(1);
    expect(polls()).toHaveLength(1);
    await tick(2000);
    expect(polls()).toHaveLength(2);

    expect(polls()[0]!.url).toBe('/api/pairing/requests/req-1');
    expect(polls()[0]!.headers['x-pairing-secret']).toBe(SECRET);
    expect(calls.every((c) => !c.url.includes(SECRET))).toBe(true);
  });

  it('remount with a stored unexpired request does NOT POST again', async () => {
    await mount();
    expect(posts()).toHaveLength(1);
    await unmount();

    // A reload: the same tab, the stored request, a fresh component.
    await mount();
    await mount();

    expect(posts()).toHaveLength(1);
    // It resumes straight away rather than waiting a whole interval to show the code.
    expect(polls().length).toBeGreaterThanOrEqual(1);
    expect(polls().at(-1)!.headers['x-pairing-secret']).toBe(SECRET);
    expect(latest.state).toBe('waiting');
    expect(latest.verificationCode).toBe('482173');
  });

  it('five reloads with a stored request never create a second one', async () => {
    store({ requestId: 'req-1', secret: SECRET, expiresAt: IN_TEN_MINUTES });
    for (let i = 0; i < 5; i++) {
      await mount();
      await unmount();
    }
    expect(posts()).toHaveLength(0);
  });

  it('a stored request past its expiresAt by this clock is still asked about, not replaced', async () => {
    // This device's clock runs 20 minutes ahead of the gateway's: the request is alive there.
    store({
      requestId: 'req-old',
      secret: 'o'.repeat(64),
      expiresAt: new Date(NOW.getTime() - 20 * 60_000).toISOString(),
    });

    await mount();

    expect(posts()).toHaveLength(0);
    expect(polls()[0]!.url).toBe('/api/pairing/requests/req-old');
    expect(latest.state).toBe('waiting');
    expect(latest.verificationCode).toBe('482173');
    expect(JSON.parse(localStorage.getItem(REQUEST_KEY)!).requestId).toBe('req-old');
  });

  it('a stored request the gateway calls expired is shown as such, and retry() POSTs a new one', async () => {
    store({
      requestId: 'req-old',
      secret: 'o'.repeat(64),
      expiresAt: new Date(NOW.getTime() - 1000).toISOString(),
    });
    pollAnswers = [
      {
        status: 200,
        body: { status: 'expired', verificationCode: '482173', expiresAt: IN_TEN_MINUTES },
      },
    ];

    await mount();

    expect(posts()).toHaveLength(0);
    expect(latest.state).toBe('expired');
    // Kept until "Zatraži ponovo", so a reload shows the same answer.
    expect(JSON.parse(localStorage.getItem(REQUEST_KEY)!).requestId).toBe('req-old');

    pollAnswers = [pending()];
    await act(async () => latest.retry());
    await flush();
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(REQUEST_KEY)!).requestId).toBe('req-1');
  });

  it('a stored request the gateway no longer knows (404) is dropped and replaced once', async () => {
    store({ requestId: 'req-gone', secret: 'g'.repeat(64), expiresAt: IN_TEN_MINUTES });
    pollAnswers = [
      {
        status: 404,
        body: {
          error: {
            code: 'PAIRING_REQUEST_NOT_FOUND',
            message: 'Zahtev nije pronađen ili je istekao. Zatražite ponovo.',
          },
        },
      },
      pending(),
    ];

    await mount();

    expect(posts()).toHaveLength(1);
    expect(latest.state).toBe('waiting');
    expect(JSON.parse(localStorage.getItem(REQUEST_KEY)!).requestId).toBe('req-1');
  });

  it('a new request that also 404s stops with the gateway’s message instead of looping', async () => {
    const notFound = {
      status: 404,
      body: {
        error: {
          code: 'PAIRING_REQUEST_NOT_FOUND',
          message: 'Zahtev nije pronađen ili je istekao. Zatražite ponovo.',
        },
      },
    };
    pollAnswers = [notFound];

    await mount();
    await tick(2000);
    await tick(2000);
    await tick(2000);

    expect(posts()).toHaveLength(2);
    expect(latest.state).toBe('error');
    expect(latest.message).toBe('Zahtev nije pronađen ili je istekao. Zatražite ponovo.');
  });

  it('approved: the body goes to the pairing store’s redeem function and the request key is removed', async () => {
    const accept = vi.spyOn(usePairingStore.getState(), 'acceptPairing');
    pollAnswers = [{ status: 200, body: approvedBody() }];

    await mount();
    await tick(2000);

    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls[0]![0]).toMatchObject({
      device: { id: 'dev-9', tenantId: 'tenant-1' },
      credential: 'c'.repeat(64),
      locatorToken: 'locator-9',
    });
    expect(readDeviceCredential()).toMatchObject({
      deviceId: 'dev-9',
      credential: 'c'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: 'locator-9',
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(localStorage.getItem(REQUEST_KEY)).toBeNull();
    expect(useSettingsStore.getState()).toMatchObject({
      locationId: 'loc-1',
      kitchenStationId: 'station-3',
    });
    // Navigated as after a redeem: no start page to hand back to, so on to the board.
    expect(host.querySelector('#home')).not.toBeNull();

    // And it stops asking.
    const pollsAfter = polls().length;
    await tick(10_000);
    expect(polls()).toHaveLength(pollsAfter);
  });

  it('approved with a start page hands the address back, as a redeemed code does', async () => {
    startPage.buildHandbackUrl.mockReturnValue('https://start.example.test/uredjaj#sacuvaj=x');
    pollAnswers = [{ status: 200, body: approvedBody() }];

    await mount();
    await tick(2000);

    expect(startPage.buildHandbackUrl).toHaveBeenCalledWith('locator-9');
    expect(startPage.goToStartPage).toHaveBeenCalledWith(
      'https://start.example.test/uredjaj#sacuvaj=x'
    );
    expect(host.querySelector('#home')).toBeNull();
    // Not marked paired: the start page sends the screen back, as after a redeemed code.
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('an approved body the store refuses shows the store’s honest message', async () => {
    const body = approvedBody();
    body.device.tenantId = null as unknown as string;
    pollAnswers = [{ status: 200, body }];

    await mount();
    await tick(2000);

    expect(readDeviceCredential()).toBeNull();
    expect(latest.state).toBe('error');
    expect(latest.message).toBe(usePairingStore.getState().error);
    expect(latest.message).toBeTruthy();
  });

  it('rejected → rejected, and retry() clears the key and POSTs anew', async () => {
    pollAnswers = [
      {
        status: 200,
        body: { status: 'rejected', verificationCode: '482173', expiresAt: IN_TEN_MINUTES },
      },
    ];

    await mount();
    await tick(2000);

    expect(latest.state).toBe('rejected');
    expect(latest.message).toBe('Zahtev je odbijen.');
    // It stops asking once the owner has said no.
    const pollsAfter = polls().length;
    await tick(10_000);
    expect(polls()).toHaveLength(pollsAfter);

    createAnswers = [created({ requestId: 'req-2', verificationCode: '119900' })];
    pollAnswers = [pending('119900')];
    await act(async () => latest.retry());
    await flush();

    expect(posts()).toHaveLength(2);
    expect(latest.state).toBe('waiting');
    expect(latest.verificationCode).toBe('119900');
    expect(JSON.parse(localStorage.getItem(REQUEST_KEY)!).requestId).toBe('req-2');
  });

  it('expired → expired with its message', async () => {
    pollAnswers = [
      {
        status: 200,
        body: { status: 'expired', verificationCode: '482173', expiresAt: IN_TEN_MINUTES },
      },
    ];
    await mount();
    await tick(2000);
    expect(latest.state).toBe('expired');
    expect(latest.message).toBe('Zahtev je istekao.');
  });

  it('approved_lost says the gateway restarted and offers a new request', async () => {
    pollAnswers = [{ status: 200, body: { status: 'approved_lost' } }];
    await mount();
    await tick(2000);
    expect(latest.state).toBe('error');
    expect(latest.message).toBe(
      'Odobrenje je stiglo, ali je gateway u međuvremenu restartovan. Zatražite ponovo.'
    );
    expect(latest.message).toBe(APPROVAL_MESSAGES.approvedLost);
  });

  it('collected while this browser already holds a credential finishes as paired', async () => {
    pollAnswers = [
      {
        status: 200,
        body: { status: 'collected', verificationCode: '482173', expiresAt: IN_TEN_MINUTES },
      },
    ];
    await mount();
    // Another tab of this till took the approval in the meantime.
    saveDeviceCredential({
      deviceId: 'dev-9',
      credential: 'c'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: 'locator-9',
    });
    await tick(2000);

    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(localStorage.getItem(REQUEST_KEY)).toBeNull();
    expect(posts()).toHaveLength(1);
    // Navigated as after a redeem, with no "Zatraži ponovo" on the way.
    expect(host.querySelector('#home')).not.toBeNull();
  });

  it('an approval arriving as the screen goes away is still stored', async () => {
    let answer!: (value: Answer) => void;
    pollAnswers = [() => new Promise<Answer>((resolve) => (answer = resolve))];

    await mount();
    await tick(2000);
    expect(polls()).toHaveLength(1);
    await unmount();

    answer({ status: 200, body: approvedBody() });
    await flush();

    expect(readDeviceCredential()).toMatchObject({ deviceId: 'dev-9', credential: 'c'.repeat(64) });
    expect(localStorage.getItem(REQUEST_KEY)).toBeNull();
  });

  it('a poll the gateway never answers times out after 10 s and the screen keeps asking', async () => {
    await mount();
    pollAnswers = ['hang'];
    await tick(2000);
    expect(polls()).toHaveLength(1);

    await tick(9_999);
    expect(latest.message).toBeUndefined();
    await tick(1);
    expect(latest.state).toBe('waiting');
    expect(latest.message).toBeTruthy();

    pollAnswers = [pending()];
    await tick(2000);
    expect(polls()).toHaveLength(2);
    expect(latest.message).toBeUndefined();
  });

  it('a create the gateway never answers ends in an honest error after 10 s', async () => {
    createAnswers = ['hang'];
    await mount();
    expect(latest.state).toBe('starting');
    await tick(10_000);
    expect(latest.state).toBe('error');
    expect(latest.message).toBeTruthy();
  });

  it('collected without a credential here says another window took it', async () => {
    pollAnswers = [
      {
        status: 200,
        body: { status: 'collected', verificationCode: '482173', expiresAt: IN_TEN_MINUTES },
      },
    ];
    await mount();
    await tick(2000);
    expect(latest.state).toBe('rejected');
    expect(latest.message).toBe('Ovaj uređaj je već preuzeo odobrenje u drugom prozoru.');
  });

  it('429 TOO_MANY_PENDING → error with the server’s message, and nothing is stored', async () => {
    const message =
      'Već 5 uređaja čeka odobrenje. Odobrite ili odbijte neki u Upravljanju lokalom, pa pokušajte ponovo.';
    createAnswers = [{ status: 429, body: { error: { code: 'TOO_MANY_PENDING', message } } }];

    await mount();

    expect(latest.state).toBe('error');
    expect(latest.message).toBe(message);
    expect(localStorage.getItem(REQUEST_KEY)).toBeNull();
    await tick(10_000);
    expect(polls()).toHaveLength(0);
  });

  it('a lost connection while waiting keeps waiting and asks again', async () => {
    await mount();
    pollAnswers = [];
    await tick(2000);
    expect(latest.state).toBe('waiting');
    expect(latest.message).toBeTruthy();

    pollAnswers = [pending()];
    await tick(2000);
    expect(latest.state).toBe('waiting');
    expect(latest.message).toBeUndefined();
  });

  it('never writes the secret or the credential to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    pollAnswers = [pending(), { status: 200, body: approvedBody() }];

    await mount();
    await tick(2000);
    await tick(2000);

    const printed = spies.flatMap((s) => s.mock.calls).map((args) => JSON.stringify(args));
    for (const line of printed) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain('c'.repeat(64));
      expect(line).not.toContain('locator-9');
    }
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });
});
