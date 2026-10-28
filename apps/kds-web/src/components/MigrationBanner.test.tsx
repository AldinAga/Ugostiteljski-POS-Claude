import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

const client = vi.hoisted(() => ({ api: { get: vi.fn() } }));
vi.mock('@/api/client', () => client);

import { MigrationBanner, MigrationBannerView, gatewayKitchenUrl } from './MigrationBanner';
import { useAuthStore } from '@/stores/authStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(<MigrationBanner />);
  });
}

describe('MigrationBanner view', () => {
  it('tells the screen where it moves', () => {
    const html = renderToStaticMarkup(
      <MigrationBannerView url="http://192.168.1.50:3100/kuhinja/" />
    );
    expect(html).toContain('Ovaj ekran se seli na gateway. Otvorite');
    expect(html).toContain('href="http://192.168.1.50:3100/kuhinja/"');
    expect(html).toContain(
      'ekran će tamo zatražiti odobrenje, a vi ga odobrite u Upravljanju lokalom → Povezivanje restorana.'
    );
    expect(html).not.toMatch(/novi kod/);
    // The PIN sentence is for the till; the kitchen screen has no staff sign-in.
    expect(html).not.toContain('PIN');
    expect(html).not.toMatch(/admin/i);
  });

  it('renders nothing without an address', () => {
    expect(renderToStaticMarkup(<MigrationBannerView url={null} />)).toBe('');
  });
});

describe('gatewayKitchenUrl', () => {
  it('appends the kitchen path to the origin', () => {
    expect(gatewayKitchenUrl('http://192.168.1.50:3100')).toBe('http://192.168.1.50:3100/kuhinja/');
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
    expect(gatewayKitchenUrl(value as string | null)).toBeNull();
  });
});

describe('MigrationBanner', () => {
  beforeEach(() => {
    client.api.get.mockReset();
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

  it('shows the gateway address in the legacy build for a signed-in screen', async () => {
    client.api.get.mockResolvedValue({ url: 'http://192.168.1.50:3100' });
    await render();
    expect(client.api.get).toHaveBeenCalledWith('/onboarding/gateway-address');
    expect(host.textContent).toContain('http://192.168.1.50:3100/kuhinja/');
  });

  it('banner absent when no gateway is linked', async () => {
    client.api.get.mockResolvedValue({ url: null });
    await render();
    expect(host.textContent).toBe('');
  });

  it('is absent, with no request, in the gateway build', async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    client.api.get.mockResolvedValue({ url: 'http://192.168.1.50:3100' });
    await render();
    expect(client.api.get).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });

  it('is absent, with no request, when nobody is signed in', async () => {
    useAuthStore.setState({ isAuthenticated: false });
    client.api.get.mockResolvedValue({ url: 'http://192.168.1.50:3100' });
    await render();
    expect(client.api.get).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });

  it('shows nothing when the lookup fails', async () => {
    client.api.get.mockRejectedValue(new Error('network'));
    await render();
    expect(host.textContent).toBe('');
  });
});
