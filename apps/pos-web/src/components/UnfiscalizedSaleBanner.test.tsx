import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { UnfiscalizedSaleBanner } from './UnfiscalizedSaleBanner';
import { useAuthStore, useCartStore } from '@/stores';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';

vi.mock('@/utils/tenant', () => ({ getActiveTenantId: () => 'tenant-1' }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function render(path = '/tables') {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <UnfiscalizedSaleBanner />
      </MemoryRouter>
    );
  });
}

describe('UnfiscalizedSaleBanner', () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ isAuthenticated: true } as never);
    useCartStore.setState({ locationId: null } as never);
    useUnfiscalizedStore.setState({ sales: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows nothing while every sale has its receipt', async () => {
    await render();
    expect(host.textContent).toBe('');
  });

  it('warns about a paid sale without a confirmed receipt and points at the receipt list', async () => {
    useUnfiscalizedStore.getState().add({ orderId: 'o1', message: 'Račun nije izdat.' });
    await render();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Račun nije izdat.');
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/fiscal');
  });

  it('is dismissed only by an explicit tap, one sale at a time', async () => {
    const { add } = useUnfiscalizedStore.getState();
    add({ orderId: 'o1', message: 'Prva.' });
    add({ orderId: 'o2', message: 'Druga.' });
    await render();
    expect(host.querySelectorAll('button')).toHaveLength(2);

    await act(async () => host.querySelector('button')!.click());
    expect(host.textContent).not.toContain('Prva.');
    expect(host.textContent).toContain('Druga.');
  });

  it('says which sale it is: table, amount and time', async () => {
    useUnfiscalizedStore.getState().add({
      orderId: 'o1',
      message: 'Račun nije izdat.',
      tableLabel: 'Sto 7',
      totalMinor: 120000,
      currency: 'RSD',
      at: new Date(2026, 11, 22, 14, 32).toISOString(),
    });
    await render();
    const text = host.textContent ?? '';
    expect(text).toContain('Sto 7');
    expect(text).toContain('1.200,00');
    expect(text).toMatch(/14[:.]32/);
  });

  it('survives a reload: stored on add, gone after dismiss', async () => {
    useUnfiscalizedStore.getState().add({ orderId: 'o1', message: 'Prva.' });
    expect(JSON.parse(localStorage.getItem('pos.unfiscalized.sales')!)).toHaveLength(1);

    // A fresh module load (F5) reads the stored list back.
    vi.resetModules();
    const reloaded = await import('@/stores/unfiscalized');
    expect(reloaded.useUnfiscalizedStore.getState().sales.map((s) => s.orderId)).toEqual(['o1']);

    reloaded.useUnfiscalizedStore.getState().dismiss('o1');
    expect(localStorage.getItem('pos.unfiscalized.sales')).toBeNull();
  });

  it.each(['/customer-display', '/login', '/pairing', '/payment'])('stays off %s', async (path) => {
    useUnfiscalizedStore.getState().add({ orderId: 'o1', message: 'Račun nije izdat.' });
    await render(path);
    expect(host.textContent).toBe('');
  });

  it('is not shown to a signed-out till', async () => {
    useAuthStore.setState({ isAuthenticated: false } as never);
    useUnfiscalizedStore.getState().add({ orderId: 'o1', message: 'Račun nije izdat.' });
    await render();
    expect(host.textContent).toBe('');
  });

  it('shows only the sales of the active tenant', async () => {
    const { add } = useUnfiscalizedStore.getState();
    add({ orderId: 'mine', message: 'Moja.', tenantId: 'tenant-1' });
    add({ orderId: 'theirs', message: 'Tuđa.', tenantId: 'tenant-2' });
    await render();
    expect(host.textContent).toContain('Moja.');
    expect(host.textContent).not.toContain('Tuđa.');
  });

  it('shows only the sales of the current location, when it is known', async () => {
    const { add } = useUnfiscalizedStore.getState();
    add({ orderId: 'a', message: 'Lokacija A.', locationId: 'loc-a' });
    add({ orderId: 'b', message: 'Lokacija B.', locationId: 'loc-b' });
    useCartStore.setState({ locationId: 'loc-a' } as never);
    await render();
    expect(host.textContent).toContain('Lokacija A.');
    expect(host.textContent).not.toContain('Lokacija B.');
  });
});
