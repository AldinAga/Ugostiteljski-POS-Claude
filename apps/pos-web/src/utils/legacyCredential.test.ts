import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The one-time move from the keys the till and the kitchen screen used to share. The gateway's
 * answers are real `Response` objects shaped exactly as site-gateway sends them
 * (core/device-self.ts: 200 { device: { id, deviceType } }; core/device-auth.ts: the uniform 401),
 * so what the code reads is what the gateway writes.
 */

const LEGACY = {
  gateway_device_id: 'dev-legacy',
  gateway_device_credential: 'l'.repeat(64),
  gateway_device_tenant_id: 'tenant-1',
  gateway_device_locator_token: 'locator-legacy',
};

function seedLegacy() {
  for (const [key, value] of Object.entries(LEGACY)) localStorage.setItem(key, value);
}

function legacyKeysLeft(): Record<string, string | null> {
  return Object.fromEntries(Object.keys(LEGACY).map((key) => [key, localStorage.getItem(key)]));
}

/** GET /api/pairing/self's 200, as core/device-self.ts sends it. */
function selfAnswer(deviceType: string | null, id = LEGACY.gateway_device_id) {
  return new Response(JSON.stringify({ device: { id, deviceType } }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** The gateway's uniform default-deny 401 (core/device-auth.ts). */
function gatewayRefusal() {
  return new Response(
    JSON.stringify({
      error: {
        code: 'DEVICE_UNAUTHORIZED',
        message: 'Valid X-Device-ID and X-Device-Credential headers are required',
      },
    }),
    { status: 401, headers: { 'content-type': 'application/json; charset=utf-8' } }
  );
}

const fetchMock = vi.fn();

async function load(servedByGateway: boolean) {
  vi.resetModules();
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', servedByGateway ? '1' : '');
  const legacy = await import('./legacyCredential');
  const credential = await import('./deviceCredential');
  return { ...legacy, ...credential };
}

describe('adopting the legacy shared credential (till)', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("takes a till's credential, under its own keys, and removes the shared ones", async () => {
    seedLegacy();
    fetchMock.mockResolvedValueOnce(selfAnswer('pos'));
    const m = await load(true);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('adopted');

    expect(m.readDeviceCredential()).toEqual({
      deviceId: 'dev-legacy',
      credential: 'l'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: 'locator-legacy',
    });
    expect(Object.values(legacyKeysLeft())).toEqual([null, null, null, null]);
    // It asked the gateway with the legacy credential itself, on the gateway's own route.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/pairing/self');
    expect(init.headers).toEqual({
      'X-Device-ID': 'dev-legacy',
      'X-Device-Credential': 'l'.repeat(64),
    });
  });

  it("refuses a kitchen screen's credential and leaves it for the kitchen screen", async () => {
    seedLegacy();
    fetchMock.mockResolvedValueOnce(selfAnswer('kds'));
    const m = await load(true);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('refused');

    expect(m.readDeviceCredential()).toBeNull();
    expect(legacyKeysLeft()).toEqual(LEGACY);
  });

  it('refuses an untyped older row instead of guessing', async () => {
    seedLegacy();
    fetchMock.mockResolvedValueOnce(selfAnswer(null));
    const m = await load(true);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('refused');
    expect(m.readDeviceCredential()).toBeNull();
    expect(legacyKeysLeft()).toEqual(LEGACY);
  });

  it('drops a credential the gateway refuses: it is dead for both apps', async () => {
    seedLegacy();
    fetchMock.mockResolvedValueOnce(gatewayRefusal());
    const m = await load(true);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('dropped');
    expect(m.readDeviceCredential()).toBeNull();
    expect(Object.values(legacyKeysLeft())).toEqual([null, null, null, null]);
  });

  it.each([
    [
      'an older gateway without the route',
      () => Promise.resolve(new Response('', { status: 404 })),
    ],
    ['a gateway fault', () => Promise.resolve(new Response('', { status: 503 }))],
    ['no network', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer about another device', () => Promise.resolve(selfAnswer('pos', 'someone-else'))],
  ])('keeps everything as it is on %s, and asks again next time', async (_label, answer) => {
    seedLegacy();
    fetchMock.mockImplementationOnce(answer);
    const m = await load(true);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('kept');
    expect(m.readDeviceCredential()).toBeNull();
    expect(legacyKeysLeft()).toEqual(LEGACY);
  });

  it('does not ask, and touches nothing, when the till already has its own credential', async () => {
    seedLegacy();
    const m = await load(true);
    m.saveDeviceCredential({ deviceId: 'till-own', credential: 'o'.repeat(64), tenantId: 't' });

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('nothing');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(m.readDeviceCredential()?.deviceId).toBe('till-own');
    // They may be the kitchen screen's: its own next load decides.
    expect(legacyKeysLeft()).toEqual(LEGACY);
  });

  it('does nothing without a complete legacy pair', async () => {
    localStorage.setItem('gateway_device_id', 'half');
    const m = await load(true);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('nothing');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('off the gateway (its own origin) takes the legacy credential without asking', async () => {
    seedLegacy();
    const m = await load(false);

    expect(await m.adoptLegacyCredentialOnLoad()).toBe('adopted');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(m.readDeviceCredential()?.deviceId).toBe('dev-legacy');
  });
});
