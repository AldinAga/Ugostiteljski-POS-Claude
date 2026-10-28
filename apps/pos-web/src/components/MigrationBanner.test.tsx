import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

import { MigrationBanner, MigrationBannerView, gatewayTillUrl } from './MigrationBanner';
import { useAuthStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(<MigrationBanner />);
  });
}

describe('MigrationBanner view', () => {
  it('tells the screen where it moves and that staff sign in with a PIN', () => {
    const html = renderToStaticMarkup(<MigrationBannerView url="http://192.168.1.50:3100/kasa/" />);
    expect(html).toContain('Ovaj ekran se seli na gateway. Otvorite');
    expect(html).toContain('href="http://192.168.1.50:3100/kasa/"');
    expect(html).toContain(
      'kasa će tamo zatražiti odobrenje, a vi je odobrite u Upravljanju lokalom → Povezivanje restorana.'
    );
    expect(html).not.toMatch(/novi kod/);
    expect(html).toContain(
      'Zaposleni se ubuduće prijavljuju samo PIN-om; PIN postavite u Upravljanju lokalom.'
    );
    expect(html).not.toMatch(/admin/i);
  });

  it('renders nothing without an address', () => {
    expect(renderToStaticMarkup(<MigrationBannerView url={null} />)).toBe('');
  });
});

describe('gatewayTillUrl', () => {
  it('appends the till path to the origin', () => {
    expect(gatewayTillUrl('http://192.168.1.50:3100')).toBe('http://192.168.1.50:3100/kasa/');
  });

  it.each([
    null,
    undefined,
    '',
    'javascript:alert(1)',
    'ftp://10.0.0.1',
    'http://u:p@10.0.0.1',
    'x',
  ])('refuses %p', (value) => {
    expect(gatewayTillUrl(value as string | null)).toBeNull();
  });
});

describe('MigrationBanner', () => {
  beforeEach(() => {
    api.get.mockReset();
    useAuthStore.setState({ isAuthenticated: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllEnvs();
  });

  it('shows the gateway address in the legacy build for a signed-in cashier', async () => {
    api.get.mockResolvedValue({ url: 'http://192.168.1.50:3100' });
    await render();
    expect(api.get).toHaveBeenCalledWith('/onboarding/gateway-address');
    expect(host.textContent).toContain('http://192.168.1.50:3100/kasa/');
    expect(host.textContent).toContain('PIN-om');
  });

  it('banner absent when no gateway is linked', async () => {
    api.get.mockResolvedValue({ url: null });
    await render();
    expect(host.textContent).toBe('');
  });

  it('is absent, with no request, in the gateway build', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    api.get.mockResolvedValue({ url: 'http://192.168.1.50:3100' });
    await render();
    expect(api.get).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });

  it('is absent, with no request, when nobody is signed in', async () => {
    useAuthStore.setState({ isAuthenticated: false });
    api.get.mockResolvedValue({ url: 'http://192.168.1.50:3100' });
    await render();
    expect(api.get).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });

  it('shows nothing when the lookup fails', async () => {
    api.get.mockRejectedValue(new Error('network'));
    await render();
    expect(host.textContent).toBe('');
  });
});
