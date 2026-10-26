import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));

import { LoginPage } from './LoginPage';
import { useAuthStore } from '@/stores';
import { saveDeviceCredential } from '@/utils/deviceCredential';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function tap(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label);
  if (!button) throw new Error('No key ' + label);
  return act(async () => {
    button.click();
  });
}

describe('LoginPage on the gateway origin', () => {
  beforeEach(async () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    cloud.post.mockReset();
    localStorage.clear();
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'c'.repeat(64), tenantId: 'tenant-1' });
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LoginPage />
        </MemoryRouter>
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllEnvs();
  });

  it('gateway mode has no employee code field', () => {
    expect(host.textContent).toContain('Unesite PIN');
    expect(host.textContent).not.toContain('Šifra zaposlenog');
    expect(host.textContent).not.toContain('šifru zaposlenog');
  });

  it('keeps Prijava disabled until the PIN has four digits', async () => {
    const submit = () =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Prijava')!;
    await tap('1');
    await tap('2');
    await tap('3');
    expect(submit().disabled).toBe(true);
    await tap('4');
    expect(submit().disabled).toBe(false);
  });

  it('shows Pogrešan PIN. after a refused PIN', async () => {
    cloud.post.mockResolvedValueOnce({ verified: false });
    for (const d of ['0', '0', '0', '0']) await tap(d);
    await tap('Prijava');
    expect(cloud.post).toHaveBeenCalledWith('/employees/verify-pin', { pin: '0000' });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Pogrešan PIN.');
  });
});
