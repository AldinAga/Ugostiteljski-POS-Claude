import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';

const postMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: { post: (...args: unknown[]) => postMock(...args) },
  PAIRING_ADOPT_PATH: '/api/pairing/adopt',
}));

const { adoptFromFragment, ADOPT_REFUSED_NOTICE } = await import('./adopt');
const { readDeviceCredential, saveDeviceCredential } = await import('@/utils/deviceCredential');
const { takePairingNotice } = await import('@/utils/deviceRejected');
const { useSettingsStore } = await import('@/stores/settingsStore');

const TOKEN = 'a1'.repeat(32);

function fragment(value: unknown) {
  const b64 = btoa(JSON.stringify(value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `#preuzmi=${b64}`;
}

/** The gateway's 200, as routes.ts POST /api/pairing/adopt sends it. */
function adopted(deviceType = 'kds') {
  return {
    device: {
      id: 'kds-cloud-1',
      siteId: 'site-1',
      name: 'Kuhinja',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '2026-10-26T08:00:00.000Z',
      updatedAt: '2026-10-26T08:00:00.000Z',
    },
    credential: 'b'.repeat(64),
    deviceType,
    kitchenStationId: 'station-1',
  };
}

/** What axios rejects with for a non-2xx answer (settle.js builds exactly this). */
function axiosRejection(status: number, data: unknown) {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  return new AxiosError(
    `Request failed with status code ${status}`,
    AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    { status, statusText: '', headers: {}, config, data }
  );
}

describe('kitchen screen adoptFromFragment', () => {
  beforeEach(() => {
    postMock.mockReset();
    localStorage.clear();
    sessionStorage.clear();
    useSettingsStore.getState().set({ locationId: '', kitchenStationId: null });
  });
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('with nothing stored, adopts and stores the screen, its location and station', async () => {
    window.history.replaceState(null, '', `/kuhinja/${fragment({ locatorToken: TOKEN })}`);
    postMock.mockResolvedValue(adopted());

    await adoptFromFragment();

    expect(postMock).toHaveBeenCalledWith('/api/pairing/adopt', {
      locatorToken: TOKEN,
      // The gateway refuses another kind's row before it rotates anything.
      expectedType: 'kds',
    });
    expect(readDeviceCredential()).toEqual({
      deviceId: 'kds-cloud-1',
      credential: 'b'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: TOKEN,
    });
    expect(useSettingsStore.getState().locationId).toBe('loc-1');
    expect(useSettingsStore.getState().kitchenStationId).toBe('station-1');
    expect(window.location.hash).toBe('');
  });

  it('ignores the fragment when a credential is already stored, and clears it', async () => {
    saveDeviceCredential({ deviceId: 'kds-here', credential: 'c'.repeat(64), tenantId: 't' });
    window.history.replaceState(null, '', `/kuhinja/${fragment({ locatorToken: TOKEN })}`);

    await adoptFromFragment();

    expect(postMock).not.toHaveBeenCalled();
    expect(readDeviceCredential()?.deviceId).toBe('kds-here');
    expect(window.location.hash).toBe('');
  });

  it('a refused adopt stores nothing and leaves the Serbian line for the code screen', async () => {
    window.history.replaceState(null, '', `/kuhinja/${fragment({ locatorToken: TOKEN })}`);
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
  });

  it("a till's identity is not stored on a kitchen screen", async () => {
    window.history.replaceState(null, '', `/kuhinja/${fragment({ locatorToken: TOKEN })}`);
    postMock.mockResolvedValue(adopted('pos'));

    await adoptFromFragment();

    expect(readDeviceCredential()).toBeNull();
    expect(takePairingNotice()).toBe(ADOPT_REFUSED_NOTICE);
  });
});
