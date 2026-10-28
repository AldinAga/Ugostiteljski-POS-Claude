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
let fetchMock: ReturnType<typeof vi.fn<[string, RequestInit?], Promise<Response>>>;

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
    fetchMock = vi.fn(async (_url: string, init: RequestInit = {}) =>
      init.method === 'POST'
        ? ({
            status: 201,
            ok: true,
            json: async () => ({
              requestId: 'req-1',
              secret: 's'.repeat(64),
              verificationCode: '482173',
              suggestedName: 'Kasa 2',
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            }),
          } as Response)
        : ({
            status: 200,
            ok: true,
            json: async () => ({ status: 'pending', verificationCode: '482173' }),
          } as Response)
    );
    vi.stubGlobal('fetch', fetchMock);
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
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('without a code it asks to be approved and shows the number, grouped', async () => {
    await render();
    await act(async () => {});
    expect(host.querySelector('h1')?.textContent).toBe('Čeka odobrenje');
    expect(host.textContent).toContain('Broj za proveru');
    expect(host.textContent).toContain('48 21 73');
    expect(host.textContent).toContain(
      'Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom.'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector('#kod')).toBeNull();
  });

  it('the state is announced through a polite live region', async () => {
    await render();
    await act(async () => {});
    const live = host.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toContain('48 21 73');
  });

  it('"Imam kod" still opens the code entry until codes are retired', async () => {
    await render();
    await act(async () => {});
    const useCode = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Imam kod');
    await act(async () => useCode!.click());
    expect(host.querySelector('h1')?.textContent).toBe('Unesite kod');
    expect(host.querySelector('#kod')).not.toBeNull();
  });

  it('the reason this till was sent back is shown on the approval screen', async () => {
    usePairingStore.setState({ error: 'Terminal je odjavljen.' });
    await render();
    await act(async () => {});
    expect(host.textContent).toContain('Terminal je odjavljen.');
  });

  it('an already-paired till does not ask the gateway for a request', async () => {
    usePairingStore.setState({ isPaired: true, deviceId: 'dev-1' });
    await render();
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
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
