import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const gateway = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { AddDeviceDialog } from './AddDeviceDialog';
import { useAuthStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function signIn(permissions: string[] | undefined) {
  useAuthStore.setState({
    user: { id: 'emp-1', tenantId: 'tenant-1', permissions },
    isAuthenticated: true,
  });
}

async function render() {
  await act(async () => {
    root.render(<AddDeviceDialog onClose={() => {}} />);
  });
}

const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    HTMLButtonElement | undefined;

async function click(el: HTMLElement | undefined) {
  if (!el) throw new Error('no such button');
  await act(async () => {
    el.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('AddDeviceDialog', () => {
  beforeEach(() => {
    gateway.post.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAuthStore.setState({ user: null, isAuthenticated: false });
  });

  it('hidden without settings.manage', async () => {
    signIn(['orders.add_item']);
    await render();
    expect(host.innerHTML).toBe('');

    signIn(undefined);
    await render();
    expect(host.innerHTML).toBe('');
  });

  it('offers both device types when the session has settings.manage', async () => {
    signIn(['settings.manage']);
    await render();
    expect(host.textContent).toContain('Dodaj uređaj');
    expect(button('Kasa')).toBeTruthy();
    expect(button('Kuhinjski ekran')).toBeTruthy();
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it("shows the gateway's 6-digit code and how long it is good", async () => {
    signIn(['settings.manage']);
    gateway.post.mockResolvedValueOnce({
      code: '482913',
      expiresAt: '2026-10-26T10:05:00.000Z',
      deviceType: 'pos',
      siteId: 'site-1',
    });
    await render();

    await click(button('Napravi kod'));

    expect(gateway.post).toHaveBeenCalledWith('/api/pairing/generate', { deviceType: 'pos' });
    expect(host.textContent).toContain('482913');
    expect(host.textContent).toContain('Kod važi 5 minuta.');
  });

  it('asks the gateway for a kitchen-screen code when that type is chosen', async () => {
    signIn(['settings.manage']);
    gateway.post.mockResolvedValueOnce({ code: '110022', deviceType: 'kds' });
    await render();

    await click(button('Kuhinjski ekran'));
    await click(button('Napravi kod'));

    expect(gateway.post).toHaveBeenCalledWith('/api/pairing/generate', { deviceType: 'kds' });
    expect(host.textContent).toContain('110022');
  });

  // The refusals are built the way the gateway sends them (routes.ts): 403 with
  // { error: { code, message } } in Serbian, wrapped by axios in response.data.
  function gatewayRefusal(code: string, message: string) {
    return { isAxiosError: true, response: { status: 403, data: { error: { code, message } } } };
  }

  it('shows the gateway’s refusal when this till may not make a code', async () => {
    signIn(['settings.manage']);
    gateway.post.mockRejectedValueOnce(
      gatewayRefusal('PAIRING_NOT_ALLOWED', 'Kod za novi uređaj može da napravi samo kasa.')
    );
    await render();

    await click(button('Napravi kod'));

    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Kod za novi uređaj može da napravi samo kasa.'
    );
    expect(host.textContent).not.toMatch(/\d{6}/);
  });

  it('says there are too many live codes when the gateway refuses a 6th', async () => {
    signIn(['settings.manage']);
    const message =
      'Već postoji 5 važećih kodova. Iskoristite ih ili sačekajte da isteknu, pa pokušajte ponovo.';
    gateway.post.mockRejectedValueOnce(gatewayRefusal('TOO_MANY_LIVE_CODES', message));
    await render();

    await click(button('Napravi kod'));

    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  });

  it('never shows a refusal that names an admin, and falls back to the fixed copy', async () => {
    signIn(['settings.manage']);
    gateway.post.mockRejectedValueOnce(gatewayRefusal('PAIRING_NOT_ALLOWED', 'Pitajte admin.'));
    await render();

    await click(button('Napravi kod'));

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Kod nije napravljen');
  });

  it('shows no code, and says so, when the gateway cannot make one', async () => {
    signIn(['settings.manage']);
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await render();

    await click(button('Napravi kod'));

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Kod nije napravljen');
    expect(host.textContent).not.toMatch(/\d{6}/);
  });
});
