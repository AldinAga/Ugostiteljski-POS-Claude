import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';

const postMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: { post: (...args: unknown[]) => postMock(...args) },
  PAIRING_ADOPT_PATH: '/api/pairing/adopt',
}));

const { adoptFromFragment, ADOPT_REFUSED_NOTICE, ADOPT_NETWORK_NOTICE, readAdoptFragment } =
  await import('./adopt');
const { readDeviceCredential, saveDeviceCredential } = await import('@/utils/deviceCredential');
const { takePairingNotice } = await import('@/utils/deviceRejected');

const TOKEN = 'a1'.repeat(32);

function fragment(value: unknown) {
  const b64 = btoa(JSON.stringify(value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `#preuzmi=${b64}`;
}

/** The gateway's 200, as routes.ts POST /api/pairing/adopt sends it. */
function adopted(deviceType = 'pos') {
  return {
    device: {
      id: 'dev-cloud-1',
      siteId: 'site-1',
      name: 'Kasa 1',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '2026-10-26T08:00:00.000Z',
      updatedAt: '2026-10-26T08:00:00.000Z',
    },
    credential: 'b'.repeat(64),
    deviceType,
    kitchenStationId: null,
  };
}

/** What axios rejects with for a non-2xx answer (settle.js builds exactly this). */
function axiosRejection(status: number, data: unknown) {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  return new AxiosError(
    `Request failed with status code ${status}`,
    status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    { status, statusText: '', headers: {}, config, data }
  );
}

function at(hash: string) {
  window.history.replaceState(null, '', `/kasa/login${hash}`);
}

describe('adoptFromFragment', () => {
  beforeEach(() => {
    postMock.mockReset();
    localStorage.clear();
    sessionStorage.clear();
  });
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('with no stored credential, adopts and stores the result like a redeem', async () => {
    at(fragment({ locatorToken: TOKEN }));
    postMock.mockResolvedValue(adopted());

    await adoptFromFragment();

    expect(postMock).toHaveBeenCalledWith('/api/pairing/adopt', {
      locatorToken: TOKEN,
      // The gateway refuses another kind's row before it rotates anything.
      expectedType: 'pos',
    });
    expect(readDeviceCredential()).toEqual({
      deviceId: 'dev-cloud-1',
      credential: 'b'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: TOKEN,
    });
    // The fragment carries a secret: gone from the address bar, path kept.
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/kasa/login');
    expect(takePairingNotice()).toBeNull();
  });

  it('ignores the fragment when a credential is already stored, and clears it', async () => {
    saveDeviceCredential({ deviceId: 'dev-old', credential: 'c'.repeat(64), tenantId: 't' });
    at(fragment({ locatorToken: TOKEN }));

    await adoptFromFragment();

    expect(postMock).not.toHaveBeenCalled();
    expect(readDeviceCredential()?.deviceId).toBe('dev-old');
    expect(window.location.hash).toBe('');
  });

  it('a refused adopt stores nothing and leaves the Serbian line for the pairing screen', async () => {
    at(fragment({ locatorToken: TOKEN }));
    postMock.mockRejectedValue(
      axiosRejection(400, {
        error: {
          code: 'INVALID_CODE',
          message: 'Kod nije ispravan ili je istekao. U Upravljanju lokalom napravite novi.',
        },
      })
    );

    await adoptFromFragment();

    expect(readDeviceCredential()).toBeNull();
    expect(takePairingNotice()).toBe(ADOPT_REFUSED_NOTICE);
    expect(ADOPT_REFUSED_NOTICE).toBe(
      'Uređaj nije prepoznat na novoj adresi gateway-a. Zatražite odobrenje ponovo.'
    );
    expect(window.location.hash).toBe('');
  });

  it('an unreachable gateway says so, not that the device is unknown', async () => {
    at(fragment({ locatorToken: TOKEN }));
    postMock.mockRejectedValue(new AxiosError('Network Error', AxiosError.ERR_NETWORK));

    await adoptFromFragment();

    expect(readDeviceCredential()).toBeNull();
    expect(takePairingNotice()).toBe(ADOPT_NETWORK_NOTICE);
  });

  it('a kitchen screen identity is not stored on a till', async () => {
    at(fragment({ locatorToken: TOKEN }));
    postMock.mockResolvedValue(adopted('kds'));

    await adoptFromFragment();

    expect(readDeviceCredential()).toBeNull();
    expect(takePairingNotice()).toBe(ADOPT_REFUSED_NOTICE);
  });

  it('does nothing without the fragment', async () => {
    at('#kod=K7QM3XPA');
    await adoptFromFragment();
    expect(postMock).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#kod=K7QM3XPA');
  });

  it('reads only a well-formed fragment', () => {
    expect(readAdoptFragment(fragment({ locatorToken: TOKEN }))).toBe(TOKEN);
    expect(readAdoptFragment('#preuzmi=!!!')).toBeNull();
    expect(readAdoptFragment(fragment({ other: 1 }))).toBeNull();
  });
});
