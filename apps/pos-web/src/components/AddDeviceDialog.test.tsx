import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { AddDeviceDialog } from './AddDeviceDialog';
import { useAuthStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function signIn(permissions: string[] | undefined) {
  // Inside act: a dialog already mounted re-renders on the store change.
  act(() => {
    useAuthStore.setState({
      user: { id: 'emp-1', tenantId: 'tenant-1', permissions },
      isAuthenticated: true,
    });
  });
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function render() {
  await act(async () => {
    root.render(<AddDeviceDialog onClose={() => {}} />);
  });
  await settle();
}

const buttons = (label: string) =>
  [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label);

async function click(el: HTMLElement | undefined) {
  if (!el) throw new Error('no such button');
  await act(async () => {
    el.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** Sets a controlled input the way a person typing does, so React's onChange runs. */
async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// What GET /api/pairing/requests answers (site-gateway api/routes.ts).
const PENDING = [
  {
    id: 'req-pos',
    deviceType: 'pos',
    suggestedName: 'Kasa 3',
    verificationCode: '482913',
    expiresAt: '2026-10-28T10:10:00.000Z',
  },
  {
    id: 'req-kds',
    deviceType: 'kds',
    suggestedName: 'Kuhinjski ekran 1',
    verificationCode: '110022',
    expiresAt: '2026-10-28T10:11:00.000Z',
  },
];

// The refusals are built the way the gateway sends them (routes.ts): { error: { code, message } }
// in Serbian, wrapped by axios in response.data.
function gatewayRefusal(status: number, code: string, message: string) {
  return { isAxiosError: true, response: { status, data: { error: { code, message } } } };
}

describe('AddDeviceDialog', () => {
  beforeEach(() => {
    gateway.get.mockReset();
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

  it('hidden without settings.manage, and asks the gateway nothing', async () => {
    signIn(['orders.add_item']);
    await render();
    expect(host.innerHTML).toBe('');

    signIn(undefined);
    await render();
    expect(host.innerHTML).toBe('');
    expect(gateway.get).not.toHaveBeenCalled();
  });

  it('lists every waiting device with its number, a name field and Odobri', async () => {
    signIn(['settings.manage']);
    gateway.get.mockResolvedValueOnce(PENDING);
    await render();

    expect(gateway.get).toHaveBeenCalledWith('/api/pairing/requests');
    expect(host.querySelector('h2')?.textContent).toBe('Uređaji koji čekaju');
    const rows = host.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('482 913');
    expect(rows[0]!.textContent).toContain('Kasa');
    expect(rows[1]!.textContent).toContain('110 022');
    expect(rows[1]!.textContent).toContain('Kuhinjski ekran');
    const names = [...host.querySelectorAll('input')].map((i) => i.value);
    expect(names).toEqual(['Kasa 3', 'Kuhinjski ekran 1']);
    // 60: the gateway refuses a longer name, the same cap as an approval in the cloud.
    expect([...host.querySelectorAll('input')].map((i) => i.maxLength)).toEqual([60, 60]);
    expect(buttons('Odobri')).toHaveLength(2);
    // The 6-digit code UI is gone: nothing here makes a code any more.
    expect(host.textContent).not.toContain('Napravi kod');
  });

  it('says so when no device is waiting', async () => {
    signIn(['settings.manage']);
    gateway.get.mockResolvedValueOnce([]);
    await render();

    expect(host.textContent).toContain('Nijedan uređaj ne čeka.');
    expect(buttons('Odobri')).toHaveLength(0);
  });

  it('approves one row with the name typed and marks it approved', async () => {
    signIn(['settings.manage']);
    gateway.get.mockResolvedValueOnce(PENDING);
    gateway.post.mockResolvedValueOnce({
      requestId: 'req-kds',
      deviceId: 'dev-new',
      name: 'Roštilj',
      deviceType: 'kds',
    });
    await render();

    await type(host.querySelectorAll('input')[1] as HTMLInputElement, 'Roštilj');
    await click(buttons('Odobri')[1]);

    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(gateway.post).toHaveBeenCalledWith('/api/pairing/requests/req-kds/approve-local', {
      name: 'Roštilj',
    });
    const rows = host.querySelectorAll('li');
    expect(rows[1]!.querySelector('[role="status"]')?.textContent).toContain('Odobreno');
    expect(rows[1]!.querySelector('input')).toBeNull();
    // The other row is untouched and still approvable.
    expect(buttons('Odobri')).toHaveLength(1);
  });

  it("shows the gateway's reason on the row when it refuses (internet is up)", async () => {
    signIn(['settings.manage']);
    gateway.get.mockResolvedValueOnce(PENDING.slice(0, 1));
    const message = 'Internet radi. Odobrite uređaj u Upravljanju lokalom → Povezivanje restorana.';
    gateway.post.mockRejectedValueOnce(gatewayRefusal(409, 'USE_ADMIN', message));
    await render();

    await click(buttons('Odobri')[0]);

    expect(host.querySelector('li [role="alert"]')?.textContent).toBe(message);
    expect(buttons('Odobri')).toHaveLength(1);
  });

  it('shows the licence lock reason when local approval is refused', async () => {
    signIn(['settings.manage']);
    gateway.get.mockResolvedValueOnce(PENDING.slice(0, 1));
    const message = 'Novi uređaj ne može da se odobri dok je licenca zaključana.';
    gateway.post.mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 423,
        data: { error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED', message },
      },
    });
    await render();

    await click(buttons('Odobri')[0]);

    expect(host.querySelector('li [role="alert"]')?.textContent).toBe(message);
    expect(buttons('Odobri')).toHaveLength(1);
  });

  it('says the list could not be loaded instead of claiming nothing waits', async () => {
    signIn(['settings.manage']);
    gateway.get.mockRejectedValueOnce(new Error('Network Error'));
    await render();

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('nisu učitani');
    expect(host.textContent).not.toContain('Nijedan uređaj ne čeka.');
  });

  it('loads the list again on Osveži', async () => {
    signIn(['settings.manage']);
    gateway.get.mockResolvedValueOnce([]).mockResolvedValueOnce(PENDING.slice(0, 1));
    await render();

    await click(buttons('Osveži')[0]);

    expect(gateway.get).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll('li')).toHaveLength(1);
  });
});
