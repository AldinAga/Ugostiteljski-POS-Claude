import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { UnfiscalizedSaleBanner } from './UnfiscalizedSaleBanner';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';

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

  it('stays off the guest-facing second screen', async () => {
    useUnfiscalizedStore.getState().add({ orderId: 'o1', message: 'Račun nije izdat.' });
    await render('/customer-display');
    expect(host.textContent).toBe('');
  });
});
