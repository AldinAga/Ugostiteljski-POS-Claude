import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: { post: (...args: unknown[]) => postMock(...args) },
  PAIRING_VERIFY_PATH: '/api/pairing/verify',
}));

const {
  usePairingStore,
  classifyPairingError,
  formatRetryAfter,
  parseRetryAfterSeconds,
  PAIRING_MESSAGES,
} = await import('./pairing');
const { readDeviceCredential } = await import('@/utils/deviceCredential');

/** Contract: apps/site-gateway/src/api/routes.ts POST /api/pairing/verify -> 200. */
function verifyResponse(overrides: Record<string, unknown> = {}) {
  return {
    device: {
      id: 'dev-1234abcd',
      siteId: 'site-1',
      name: 'pos-dev-12',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '2026-08-24T09:00:00.000Z',
      updatedAt: '2026-08-24T09:00:00.000Z',
      ...overrides,
    },
    credential: 'a'.repeat(64),
  };
}

function axiosErrorWith(status: number, headers: Record<string, string> = {}) {
  return { isAxiosError: true, response: { status, headers, data: {} } };
}

function resetStore() {
  usePairingStore.setState({
    deviceId: null,
    isPaired: false,
    isSubmitting: false,
    errorKind: null,
    error: null,
    retryAfterSeconds: null,
  });
}

describe('pairing store', () => {
  beforeEach(() => {
    postMock.mockReset();
    localStorage.clear();
    resetStore();
  });

  it('redeems the code and persists the once-only credential', async () => {
    postMock.mockResolvedValueOnce(verifyResponse());

    const ok = await usePairingStore.getState().pair('123456');

    expect(ok).toBe(true);
    expect(postMock).toHaveBeenCalledWith('/api/pairing/verify', { code: '123456' });
    expect(readDeviceCredential()).toEqual({
      deviceId: 'dev-1234abcd',
      credential: 'a'.repeat(64),
      tenantId: 'tenant-1',
    });
    expect(usePairingStore.getState().isPaired).toBe(true);
    expect(usePairingStore.getState().error).toBeNull();
  });

  it('passes an optional terminal name through to the gateway', async () => {
    postMock.mockResolvedValueOnce(verifyResponse());

    await usePairingStore.getState().pair('123456', 'Kasa 1');

    expect(postMock).toHaveBeenCalledWith('/api/pairing/verify', {
      code: '123456',
      name: 'Kasa 1',
    });
  });

  it('refuses to store a credential minted without a tenant (it could never authenticate)', async () => {
    // DeviceAuthService rejects a device row with a null tenant_id with the same uniform 401,
    // so storing this would leave a terminal that looks paired and 401s on every order.
    postMock.mockResolvedValueOnce(verifyResponse({ tenantId: null }));

    const ok = await usePairingStore.getState().pair('123456');

    expect(ok).toBe(false);
    expect(readDeviceCredential()).toBeNull();
    expect(usePairingStore.getState().isPaired).toBe(false);
    expect(usePairingStore.getState().errorKind).toBe('unconfigured-gateway');
    expect(usePairingStore.getState().error).toBe(PAIRING_MESSAGES['unconfigured-gateway']);
  });

  it('maps a 400 to Serbian "get a new code" copy, not the gateway English string', async () => {
    postMock.mockRejectedValueOnce(axiosErrorWith(400));

    const ok = await usePairingStore.getState().pair('000000');

    expect(ok).toBe(false);
    expect(usePairingStore.getState().errorKind).toBe('invalid-code');
    expect(usePairingStore.getState().error).toBe(
      'Kod nije ispravan ili je istekao. Zatražite novi kod od menadžera.'
    );
    expect(readDeviceCredential()).toBeNull();
  });

  it('maps a 429 to a wait instruction carrying the gateway Retry-After', async () => {
    postMock.mockRejectedValueOnce(axiosErrorWith(429, { 'retry-after': '300' }));

    await usePairingStore.getState().pair('000000');

    const state = usePairingStore.getState();
    expect(state.errorKind).toBe('rate-limited');
    expect(state.retryAfterSeconds).toBe(300);
    expect(state.error).toContain('Previše neuspešnih pokušaja');
    expect(state.error).toContain('5 minuta');
  });

  it('maps an unreachable gateway to network copy rather than a raw axios message', async () => {
    postMock.mockRejectedValueOnce({ isAxiosError: true, request: {} });

    await usePairingStore.getState().pair('123456');

    expect(usePairingStore.getState().errorKind).toBe('network');
    expect(usePairingStore.getState().error).toContain('Gateway');
  });

  it('unpair clears storage and flips back to unpaired', async () => {
    postMock.mockResolvedValueOnce(verifyResponse());
    await usePairingStore.getState().pair('123456');

    usePairingStore.getState().unpair();

    expect(readDeviceCredential()).toBeNull();
    expect(usePairingStore.getState().isPaired).toBe(false);
  });
});

describe('classifyPairingError', () => {
  it('falls back to the limiter window when Retry-After is missing or unparseable', () => {
    expect(classifyPairingError(axiosErrorWith(429)).retryAfterSeconds).toBe(300);
    expect(
      classifyPairingError(axiosErrorWith(429, { 'retry-after': 'soon' })).retryAfterSeconds
    ).toBe(300);
  });

  it('treats every non-400/429 failure as a connectivity problem', () => {
    expect(classifyPairingError(axiosErrorWith(500).response ? axiosErrorWith(500) : {}).kind).toBe(
      'network'
    );
    expect(classifyPairingError(new Error('boom')).kind).toBe('network');
  });
});

describe('retry-after formatting', () => {
  it('parses delta-seconds and rounds up', () => {
    expect(parseRetryAfterSeconds('45')).toBe(45);
    expect(parseRetryAfterSeconds('12.2')).toBe(13);
    expect(parseRetryAfterSeconds('-1')).toBe(300);
  });

  it('speaks seconds for short waits and minutes for long ones', () => {
    expect(formatRetryAfter(45)).toContain('45 sekundi');
    expect(formatRetryAfter(300)).toContain('5 minuta');
  });
});

describe('pairing keeps the device tenant', () => {
  beforeEach(() => {
    postMock.mockReset();
    localStorage.clear();
    resetStore();
  });

  it('persists the tenant the gateway reports for the paired device', async () => {
    postMock.mockResolvedValueOnce(verifyResponse({ tenantId: 'tenant-real' }));
    await usePairingStore.getState().pair('123456');
    expect(readDeviceCredential()?.tenantId).toBe('tenant-real');
  });

  it('re-pairing to another restaurant replaces the stored tenant', async () => {
    postMock.mockResolvedValueOnce(verifyResponse({ id: 'dev-a', tenantId: 'tenant-a' }));
    await usePairingStore.getState().pair('111111');
    postMock.mockResolvedValueOnce(verifyResponse({ id: 'dev-b', tenantId: 'tenant-b' }));
    await usePairingStore.getState().pair('222222');
    expect(readDeviceCredential()).toMatchObject({ deviceId: 'dev-b', tenantId: 'tenant-b' });
  });

  it('forgets the tenant together with the credential on un-pair', async () => {
    postMock.mockResolvedValueOnce(verifyResponse({ tenantId: 'tenant-real' }));
    await usePairingStore.getState().pair('123456');
    usePairingStore.getState().unpair();
    expect(readDeviceCredential()).toBeNull();
    expect(localStorage.getItem('gateway_device_tenant_id')).toBeNull();
  });
});

describe('a pairing stored without a tenant (older bundle)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it('is treated as unpaired: credential dropped, Serbian re-pair message', async () => {
    localStorage.setItem('gateway_device_id', 'old-dev');
    localStorage.setItem('gateway_device_credential', 'a'.repeat(64));

    const { usePairingStore: fresh } = await import('./pairing');

    expect(fresh.getState().isPaired).toBe(false);
    expect(fresh.getState().deviceId).toBeNull();
    expect(fresh.getState().error).toBe(
      'Terminal treba ponovo povezati — zatražite novi kod od menadžera.'
    );
    expect(localStorage.getItem('gateway_device_id')).toBeNull();
    expect(localStorage.getItem('gateway_device_credential')).toBeNull();
  });

  it('a complete pairing stays paired with no message', async () => {
    localStorage.setItem('gateway_device_id', 'dev');
    localStorage.setItem('gateway_device_credential', 'a'.repeat(64));
    localStorage.setItem('gateway_device_tenant_id', 'tenant-1');

    const { usePairingStore: fresh } = await import('./pairing');

    expect(fresh.getState().isPaired).toBe(true);
    expect(fresh.getState().error).toBeNull();
  });
});

describe('pairing copy', () => {
  it('no pairing message names an admin', () => {
    for (const message of Object.values(PAIRING_MESSAGES)) {
      expect(message).not.toMatch(/admin/i);
      expect(message).not.toMatch(/TENANT_ID/);
    }
    expect(PAIRING_MESSAGES['unconfigured-gateway']).toBe(
      'Gateway još nije povezan sa oblakom, pa se ovaj uređaj ne može povezati. Kod je iskorišćen — u Upravljanju lokalom napravite novi.'
    );
  });

  it('the pairing page does not tell the cashier an administrator makes the code', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const source = readFileSync(join(__dirname, '..', 'routes', 'PairingPage.tsx'), 'utf8');
    expect(source).not.toMatch(/administrator/i);
    expect(source).toContain('Napravite ga na stranici „Povezivanje uređaja“:');
  });

  it('the cart store does not send a cashier to an administrator', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const source = readFileSync(join(__dirname, 'cart.ts'), 'utf8');
    expect(source).not.toMatch(/administrator/i);
    expect(source).toContain('Obratite se menadžeru.');
  });
});
