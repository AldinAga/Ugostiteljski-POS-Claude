/**
 * Reading the payments of a bill can be refused by the licence lock too. The cashier is then told
 * the licence reason, not the generic "could not be loaded" that reads like a broken connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { usePaymentSummary } from './usePaymentSummary';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const { error } = usePaymentSummary('order-1');
  return <p data-testid="err">{error ?? ''}</p>;
}

const failure = (status: number, data: unknown) =>
  Object.assign(new Error(String(status)), { isAxiosError: true, response: { status, data } });

let host: HTMLDivElement;
let root: Root;

async function mountWith(error: unknown) {
  gateway.get.mockRejectedValue(error);
  await act(async () => {
    root.render(<Probe />);
  });
  return host.querySelector('[data-testid="err"]')!.textContent ?? '';
}

beforeEach(() => {
  gateway.get.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('payment list load under a licence lock', () => {
  it('a gateway 423 says the licence reason', async () => {
    const text = await mountWith(
      failure(423, { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' })
    );
    expect(text).toContain('Licenca je blokirana: pretplata je suspendovana.');
    expect(text).toContain('nije moguće učitati');
    expect(text).not.toContain('Locked');
  });

  it('a cloud 402 says the licence reason', async () => {
    const text = await mountWith(failure(402, { code: 'subscription_expired' }));
    expect(text).toContain('Licenca je istekla.');
  });

  it('any other refusal keeps the plain sentence', async () => {
    const text = await mountWith(failure(500, {}));
    expect(text).toBe('Uplate za ovaj račun trenutno nije moguće učitati.');
  });
});
