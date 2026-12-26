import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const gateway = vi.hoisted(() => ({ post: vi.fn() }));
const startPage = vi.hoisted(() => ({ goToStartPage: vi.fn(), buildHandbackUrl: vi.fn() }));

vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/utils/startPage', () => startPage);

import { PairingPage } from './PairingPage';
import { usePairingStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
// vitest 4 takes the whole function type as the single type argument of vi.fn.
let fetchMock: Mock<(input: string, init?: RequestInit) => Promise<Response>>;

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
      errorKind: null,
      error: null,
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
      'Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom → Povezivanje restorana.'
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

  it('offers no way to a typed code', async () => {
    await render();
    await act(async () => {});
    const labels = [...host.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).not.toContain('Imam kod');
    expect(host.querySelector('input')).toBeNull();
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

  it('a #kod= address is no longer redeemed: it asks to be approved like any other visit', async () => {
    window.history.replaceState(null, '', '/pairing#kod=K7QM3XPA');

    await render();
    await act(async () => {});

    expect(gateway.post).not.toHaveBeenCalled();
    expect(host.querySelector('h1')?.textContent).toBe('Čeka odobrenje');
    // The only call is the approval request; nothing carries the code anywhere.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('K7QM3XPA');
  });
});

describe('PairingPage on the legacy cloud-served build', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '0');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    gateway.post.mockReset();
    usePairingStore.setState({ deviceId: null, isPaired: false, errorKind: null, error: null });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('has no code keypad and says the till pairs through the gateway now', async () => {
    await render();

    expect(host.querySelector('h1')?.textContent).toBe('Kasa se povezuje preko gateway-a');
    expect(host.textContent).toContain('adresu sa nalepnice gateway-a');
    expect(host.querySelector('.numeric-keypad, input')).toBeNull();
    expect(gateway.post).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
