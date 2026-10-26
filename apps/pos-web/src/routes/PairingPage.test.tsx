import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const gateway = vi.hoisted(() => ({ post: vi.fn() }));
const startPage = vi.hoisted(() => ({ goToStartPage: vi.fn(), buildHandbackUrl: vi.fn() }));

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: gateway,
  PAIRING_VERIFY_PATH: '/api/pairing/verify',
  PAIRING_REDEEM_PATH: '/api/pairing/redeem',
}));
vi.mock('@/utils/startPage', () => startPage);

import { PairingPage } from './PairingPage';
import { usePairingStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function redeemResponse() {
  return {
    device: {
      id: 'dev-1',
      siteId: 's',
      name: 'Kasa',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '',
      updatedAt: '',
    },
    credential: 'a'.repeat(64),
    locatorToken: 'loc-token',
    deviceType: 'pos',
    kitchenStationId: null,
  };
}

async function render() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/pairing']}>
        <PairingPage />
      </MemoryRouter>
    );
  });
}

describe('PairingPage on the gateway origin', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    gateway.post.mockReset();
    startPage.goToStartPage.mockReset();
    startPage.buildHandbackUrl.mockReset().mockReturnValue(null);
    localStorage.clear();
    usePairingStore.setState({
      deviceId: null,
      isPaired: false,
      isSubmitting: false,
      errorKind: null,
      error: null,
      retryAfterSeconds: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllEnvs();
    window.history.replaceState(null, '', '/');
  });

  it('is headed "Unesite kod"', async () => {
    await render();
    expect(host.querySelector('h1')?.textContent).toBe('Unesite kod');
  });

  it('auto-submits the code from the fragment and clears it', async () => {
    gateway.post.mockResolvedValueOnce(redeemResponse());
    window.history.replaceState(null, '', '/pairing#kod=K7QM3XPA');

    await render();

    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(gateway.post).toHaveBeenCalledWith('/api/pairing/redeem', { code: 'K7QM3XPA' });
    expect(window.location.hash).toBe('');
  });

  it('hands the device identity to the cloud start page once, after success', async () => {
    gateway.post.mockResolvedValueOnce(redeemResponse());
    startPage.buildHandbackUrl.mockReturnValue('https://start.example/uredjaj#sacuvaj=abc');
    window.history.replaceState(null, '', '/pairing#kod=K7QM3XPA');

    await render();

    expect(startPage.buildHandbackUrl).toHaveBeenCalledWith('loc-token');
    expect(startPage.goToStartPage).toHaveBeenCalledTimes(1);
    expect(startPage.goToStartPage).toHaveBeenCalledWith(
      'https://start.example/uredjaj#sacuvaj=abc'
    );
  });

  it('does not submit a fragment that is not a well-formed code', async () => {
    window.history.replaceState(null, '', '/pairing#kod=ABC');
    await render();
    expect(gateway.post).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });
});
