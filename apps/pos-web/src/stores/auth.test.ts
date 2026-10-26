import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionMemory } from '@/utils/sessionAuth';
import { saveDeviceCredential } from '@/utils/deviceCredential';
import {
  clearEmployeeAssertion,
  readEmployeeAssertion,
  setEmployeeAssertion,
} from '@/utils/employeeAssertion';

const postMock = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...args: unknown[]) => postMock(...args) } }));
vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: '/api/backend', timeout: 1000 },
  },
}));

const { useAuthStore } = await import('./auth');

describe('POS auth store', () => {
  beforeEach(() => {
    postMock.mockReset();
    clearSessionMemory();
    localStorage.clear();
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
  });

  it('establishes a cookie session without persisting the returned access token', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    postMock.mockResolvedValueOnce({
      verified: true,
      employeeId: 'emp-1',
      accessToken: 'legacy-body-token',
      expiresIn: 900,
      csrfToken: 'csrf-1',
    });

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: true,
      user: { id: 'emp-1', employeeCode: 'EMP001', tenantId: 'tenant-1' },
    });
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it("signs the PIN in to the PAIRED device's tenant, not the build-time one", async () => {
    saveDeviceCredential({
      deviceId: 'dev-1',
      credential: 'c'.repeat(64),
      tenantId: 'tenant-real',
    });
    postMock.mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(postMock).toHaveBeenCalledWith('/employees/verify-pin', {
      tenantId: 'tenant-real',
      employeeCode: 'EMP001',
      pin: '1234',
    });
    expect(useAuthStore.getState().user?.tenantId).toBe('tenant-real');
  });

  it('after re-pairing to another restaurant the next PIN login uses the new tenant', async () => {
    postMock.mockResolvedValue({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'c'.repeat(64), tenantId: 'tenant-a' });
    await useAuthStore.getState().loginWithPin('EMP001', '1234');
    saveDeviceCredential({ deviceId: 'dev-2', credential: 'd'.repeat(64), tenantId: 'tenant-b' });
    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    const verifyCalls = postMock.mock.calls.filter((c) => c[0] === '/employees/verify-pin');
    expect(verifyCalls.map((c) => (c[1] as { tenantId: string }).tenantId)).toEqual([
      'tenant-a',
      'tenant-b',
    ]);
  });

  // Final review I1: the till hides payment voids from users without payments.void, which needs
  // the permission list right after a PIN login too -- not only after a page reload.
  it('loads the effective permissions from /auth/me right after a PIN login', async () => {
    postMock.mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'emp-1',
          firstName: 'Mika',
          lastName: 'Mikić',
          email: 'mika@example.com',
          tenantId: 'tenant-1',
          permissions: ['orders.create', 'payments.void'],
          csrfToken: 'csrf-1',
        }),
        { status: 200 }
      )
    );

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(fetchSpy).toHaveBeenCalledWith('/api/backend/auth/me', expect.anything());
    expect(useAuthStore.getState().user).toMatchObject({
      id: 'emp-1',
      employeeCode: 'EMP001',
      permissions: ['orders.create', 'payments.void'],
    });
  });

  it('a PIN login still succeeds when the permission lookup fails, with no permissions (fail closed)', async () => {
    postMock.mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.permissions ?? []).toEqual([]);
  });

  // The gateway refuses voids without a cloud-signed employee assertion, so the till fetches one
  // for the employee who just logged in and holds it in memory only.
  it('fetches the gateway employee assertion right after a PIN login', async () => {
    postMock
      .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
      .mockResolvedValueOnce({ assertion: 'signed-for-emp-1', expiresAt: '2099-01-01T00:00:00Z' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(postMock).toHaveBeenCalledWith('/auth/gateway-assertion');
    expect(readEmployeeAssertion()).toBe('signed-for-emp-1');
  });

  it('a failed assertion fetch leaves none (voids refused), and the login still succeeds', async () => {
    setEmployeeAssertion('left-over-from-previous-user');
    postMock
      .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
      .mockRejectedValueOnce(new Error('503'));
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await useAuthStore.getState().loginWithPin('EMP001', '1234');

    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(readEmployeeAssertion()).toBeNull();
  });

  // Review M7: a shift can outlast the 12-hour assertion; re-fetch it before it expires.
  it('refreshes the assertion 10 minutes before it expires', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      postMock
        .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
        .mockResolvedValueOnce({
          assertion: 'first',
          expiresAt: new Date(now + 60 * 60_000).toISOString(),
        })
        .mockResolvedValueOnce({
          assertion: 'second',
          expiresAt: new Date(now + 2 * 60 * 60_000).toISOString(),
        });
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));

      await useAuthStore.getState().loginWithPin('EMP001', '1234');
      expect(readEmployeeAssertion()).toBe('first');

      await vi.advanceTimersByTimeAsync(49 * 60_000);
      expect(readEmployeeAssertion()).toBe('first');
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(readEmployeeAssertion()).toBe('second');
    } finally {
      clearEmployeeAssertion();
      vi.useRealTimers();
    }
  });

  /**
   * Review N4: a refresh during a WAN outage used to drop the still-valid assertion and never
   * retry, so the till lost voids until the next login. Now the current assertion stays until a
   * new one arrives, a failed refresh is retried with backoff, and regained connectivity retries
   * at once.
   */
  describe('refresh failures', () => {
    async function loginWithFirstAssertion(now: number) {
      postMock
        .mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' })
        .mockResolvedValueOnce({
          assertion: 'first',
          expiresAt: new Date(now + 60 * 60_000).toISOString(),
        });
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await useAuthStore.getState().loginWithPin('EMP001', '1234');
      expect(readEmployeeAssertion()).toBe('first');
    }

    it('keeps the current assertion when a refresh fails, and retries with backoff', async () => {
      vi.useFakeTimers();
      try {
        const now = Date.now();
        await loginWithFirstAssertion(now);

        postMock.mockRejectedValueOnce(new Error('WAN down'));
        await vi.advanceTimersByTimeAsync(50 * 60_000); // refresh fires (10 min before expiry)
        expect(postMock).toHaveBeenLastCalledWith('/auth/gateway-assertion');
        expect(readEmployeeAssertion()).toBe('first'); // still usable

        postMock.mockResolvedValueOnce({
          assertion: 'second',
          expiresAt: new Date(now + 3 * 60 * 60_000).toISOString(),
        });
        await vi.advanceTimersByTimeAsync(61_000); // first retry after ~1 minute
        expect(readEmployeeAssertion()).toBe('second');
      } finally {
        await useAuthStore.getState().logout();
        vi.useRealTimers();
      }
    });

    it('backs off further after repeated failures', async () => {
      vi.useFakeTimers();
      try {
        const now = Date.now();
        await loginWithFirstAssertion(now);
        const calls = () =>
          postMock.mock.calls.filter((c) => c[0] === '/auth/gateway-assertion').length;

        postMock.mockRejectedValue(new Error('WAN down'));
        await vi.advanceTimersByTimeAsync(50 * 60_000); // refresh #1 fails
        const afterFirst = calls();
        await vi.advanceTimersByTimeAsync(61_000); // retry 1 (after 1 min) fails
        expect(calls()).toBe(afterFirst + 1);
        await vi.advanceTimersByTimeAsync(61_000); // not yet: next wait is 2 min
        expect(calls()).toBe(afterFirst + 1);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(calls()).toBe(afterFirst + 2);
        expect(readEmployeeAssertion()).toBe('first');
      } finally {
        postMock.mockReset();
        await useAuthStore
          .getState()
          .logout()
          .catch(() => {});
        vi.useRealTimers();
      }
    });

    it('retries at once when the browser regains connectivity', async () => {
      vi.useFakeTimers();
      try {
        const now = Date.now();
        await loginWithFirstAssertion(now);
        postMock.mockRejectedValueOnce(new Error('WAN down'));
        await vi.advanceTimersByTimeAsync(50 * 60_000); // refresh fails, retry scheduled

        postMock.mockResolvedValueOnce({
          assertion: 'after-online',
          expiresAt: new Date(now + 3 * 60 * 60_000).toISOString(),
        });
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);

        expect(readEmployeeAssertion()).toBe('after-online');
      } finally {
        await useAuthStore.getState().logout();
        vi.useRealTimers();
      }
    });
  });

  it('logout drops the assertion so the next person at the till cannot use it', async () => {
    setEmployeeAssertion('signed-for-emp-1');
    postMock.mockResolvedValueOnce(undefined);

    await useAuthStore.getState().logout();

    expect(readEmployeeAssertion()).toBeNull();
  });

  it('bootstraps identity from /auth/me instead of browser storage', async () => {
    localStorage.setItem('auth_token', 'stale-token-that-must-be-ignored');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'emp-2',
          firstName: 'Ana',
          lastName: 'Anić',
          email: 'ana@example.com',
          tenantId: 'tenant-1',
          permissions: [],
          csrfToken: 'csrf-2',
        }),
        { status: 200 }
      )
    );

    await useAuthStore.getState().checkAuth();
    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: true,
      user: { id: 'emp-2', firstName: 'Ana' },
    });
  });

  it('calls server logout before clearing local UI state', async () => {
    useAuthStore.setState({
      user: { id: 'emp-1', tenantId: 'tenant-1' },
      isAuthenticated: true,
    });
    let resolveLogout!: () => void;
    postMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveLogout = resolve))
    );

    const logout = useAuthStore.getState().logout();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(postMock).toHaveBeenCalledWith('/auth/logout');
    resolveLogout();
    await logout;
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });
});

describe('POS auth store: PIN alone on a paired terminal', () => {
  beforeEach(() => {
    postMock.mockReset();
    clearSessionMemory();
    localStorage.clear();
    saveDeviceCredential({
      deviceId: 'dev-1',
      credential: 'c'.repeat(64),
      tenantId: 'tenant-real',
    });
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
  });

  function pinError(status: number, data: unknown) {
    return Object.assign(new Error('failed'), { isAxiosError: true, response: { status, data } });
  }

  it('posts pin only', async () => {
    postMock.mockResolvedValueOnce({ verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' });

    await useAuthStore.getState().loginWithPin('1234');

    expect(postMock).toHaveBeenCalledWith('/employees/verify-pin', { pin: '1234' });
    expect(useAuthStore.getState()).toMatchObject({
      isAuthenticated: true,
      user: { id: 'emp-1', tenantId: 'tenant-real' },
    });
  });

  it('wrong PIN shows Pogrešan PIN.', async () => {
    postMock.mockResolvedValueOnce({ verified: false, message: 'Neispravan unos.' });

    await expect(useAuthStore.getState().loginWithPin('0000')).rejects.toThrow('Pogrešan PIN.');

    expect(useAuthStore.getState().error).toBe('Pogrešan PIN.');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('an employee without a PIN lookup gets the same refusal', async () => {
    // The cloud answers verified:false without an employee id for a row it will not accept.
    postMock.mockResolvedValueOnce({ verified: false });
    await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();
    expect(useAuthStore.getState().error).toBe('Pogrešan PIN.');
  });

  it('a throttled PIN request (429, not PIN_LOCKED) shows Serbian copy, not the English text', async () => {
    postMock.mockRejectedValueOnce(
      pinError(429, { statusCode: 429, message: 'ThrottlerException: Too Many Requests' })
    );

    await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();

    expect(useAuthStore.getState().error).toBe(
      'Previše pokušaja. Sačekajte minut pa pokušajte ponovo.'
    );
  });

  // What the gateway's proxy answers when the cloud cannot be reached: @fastify/reply-from's
  // errors, serialised by Fastify as { statusCode, code, error, message } (English).
  it.each([
    [503, 'FST_REPLY_FROM_SERVICE_UNAVAILABLE', 'Service Unavailable'],
    [504, 'FST_REPLY_FROM_GATEWAY_TIMEOUT', 'Gateway Timeout'],
    [504, 'FST_REPLY_FROM_TIMEOUT', 'Timeout'],
    [502, 'FST_REPLY_FROM_BAD_GATEWAY', 'Bad Gateway'],
    [500, 'ECONNRESET', 'Connection Reset'],
  ])(
    'a %i from the proxy (%s) says the cloud is out of reach, in Serbian',
    async (status, code, text) => {
      postMock.mockRejectedValueOnce(
        pinError(status, { statusCode: status, code, error: text, message: text })
      );

      await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();

      expect(useAuthStore.getState().error).toBe(
        'Nema veze sa oblakom. Prijava PIN-om radi čim se internet vrati.'
      );
    }
  );

  it("a 401 without a code (the cloud refused the gateway's own credential) names who can fix it", async () => {
    // GatewayTerminalGuard: UnauthorizedException('Invalid device credential'), as Nest sends it.
    postMock.mockRejectedValueOnce(
      pinError(401, {
        statusCode: 401,
        message: 'Invalid device credential',
        error: 'Unauthorized',
      })
    );

    await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();

    expect(useAuthStore.getState().error).toBe(
      'Gateway nije povezan sa oblakom. Obratite se menadžeru.'
    );
  });

  it("a refused till never shows the cloud's English TERMINAL_REFUSED text", async () => {
    // gateway-terminal.guard.ts: { code: TERMINAL_REFUSED, message: 'Invalid device credential' }.
    postMock.mockRejectedValueOnce(
      pinError(401, { code: 'TERMINAL_REFUSED', message: 'Invalid device credential' })
    );

    await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();

    expect(useAuthStore.getState().error).toBe(
      'Terminal treba ponovo povezati — zatražite novi kod od menadžera.'
    );
  });

  it("a pending till's 503 keeps the gateway's own Serbian wording", async () => {
    const message = 'Uređaj se još povezuje sa oblakom. Sačekajte malo.';
    postMock.mockRejectedValueOnce(pinError(503, { error: { code: 'TERMINAL_PENDING', message } }));

    await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();

    expect(useAuthStore.getState().error).toBe(message);
  });

  it('a locked till shows the PIN_LOCKED message', async () => {
    const message = 'Previše pogrešnih PIN-ova. Pokušajte ponovo za 15 min.';
    postMock.mockRejectedValueOnce(pinError(429, { code: 'PIN_LOCKED', message }));

    await expect(useAuthStore.getState().loginWithPin('1234')).rejects.toThrow();

    expect(useAuthStore.getState().error).toBe(message);
  });
});
