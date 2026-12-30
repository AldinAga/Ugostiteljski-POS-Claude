import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const gateway = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
vi.mock('@/components/DemoChip', () => ({ DemoChip: () => null }));

import { TestModePage } from './TestModePage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OFF = {
  trainingMode: false,
  trainingAvailable: true,
  complianceMode: 'optional',
  canChooseNonFiscal: false,
};
const ON = { ...OFF, trainingMode: true, canChooseNonFiscal: true };

let host: HTMLDivElement;
let root: Root;

const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text);

async function mount(read: unknown = OFF) {
  gateway.get.mockImplementation(async () => {
    if (read instanceof Error) throw read;
    return read;
  });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <TestModePage />
      </MemoryRouter>
    );
  });
}

const click = async (text: string) =>
  act(async () => {
    button(text)!.click();
  });

beforeEach(() => {
  gateway.get.mockReset();
  gateway.put.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('test mode screen', () => {
  it('off: no TEST REŽIM mark, and turning it on asks first, sending nothing', async () => {
    await mount();
    expect(host.textContent).not.toContain('TEST REŽIM');
    await click('Uključi test režim');
    expect(host.textContent).toContain('NE šalju se poreskoj upravi');
    expect(gateway.put).not.toHaveBeenCalled();
  });

  it('cancelling the confirmation sends nothing and goes back', async () => {
    await mount();
    await click('Uključi test režim');
    await click('Odustani');
    expect(gateway.put).not.toHaveBeenCalled();
    expect(button('Uključi test režim')).toBeTruthy();
  });

  it('confirming turns it on once and shows the TEST REŽIM mark', async () => {
    gateway.put.mockResolvedValue(ON);
    await mount();
    await click('Uključi test režim');
    await click('Da, uključi test režim');
    expect(gateway.put).toHaveBeenCalledTimes(1);
    expect(gateway.put).toHaveBeenCalledWith('/fiscal/training-mode', { enabled: true });
    expect(host.textContent).toContain('TEST REŽIM');
    expect(host.textContent).toContain('Test režim je uključen');
  });

  it('on: shows the mark, and turning it off needs no confirmation', async () => {
    gateway.put.mockResolvedValue(OFF);
    await mount(ON);
    expect(host.textContent).toContain('TEST REŽIM');
    await click('Isključi test režim');
    expect(gateway.put).toHaveBeenCalledWith('/fiscal/training-mode', { enabled: false });
    expect(host.textContent).not.toContain('TEST REŽIM');
  });

  it('a double tap on the confirmation sends one request', async () => {
    let release!: (v: unknown) => void;
    gateway.put.mockImplementation(() => new Promise((r) => (release = r)));
    await mount();
    await click('Uključi test režim');
    await act(async () => {
      const b = button('Da, uključi test režim')!;
      b.click();
      b.click();
    });
    expect(gateway.put).toHaveBeenCalledTimes(1);
    await act(async () => release(ON));
  });

  it('TRAINING_CLOSED: says it is closed for good, stays off, and offers no way back', async () => {
    gateway.put.mockRejectedValue({
      response: { status: 409, data: { code: 'TRAINING_CLOSED', error: 'x' } },
    });
    await mount();
    await click('Uključi test režim');
    gateway.get.mockImplementation(async () => ({ ...OFF, trainingAvailable: false }));
    await click('Da, uključi test režim');
    expect(host.textContent).toContain('izdao pravi fiskalni račun');
    expect(host.textContent).not.toContain('TEST REŽIM');
    expect(button('Uključi test režim')).toBeUndefined();
  });

  it('REAL_RECEIPT_PENDING: says to wait for the real receipt to be sent', async () => {
    gateway.put.mockRejectedValue({
      response: { status: 409, data: { code: 'REAL_RECEIPT_PENDING' } },
    });
    await mount();
    await click('Uključi test režim');
    await click('Da, uključi test režim');
    expect(host.textContent).toContain('čeka slanje ili nije izdat');
    expect(host.textContent).not.toContain('TEST REŽIM');
    // Still off and can be asked again later.
    expect(button('Uključi test režim')).toBeTruthy();
  });

  it('a refusal for lack of the owner is told in plain words', async () => {
    gateway.put.mockRejectedValue({ response: { status: 403, data: { error: 'Forbidden' } } });
    await mount();
    await click('Uključi test režim');
    await click('Da, uključi test režim');
    expect(host.textContent).toContain('samo vlasnik');
  });

  it('a switch that went through but whose answer and re-read are lost is not shown as "off"', async () => {
    gateway.put.mockRejectedValue(new Error('Network Error'));
    await mount();
    await click('Uključi test režim');
    gateway.get.mockImplementation(async () => {
      throw new Error('Network Error');
    });
    await click('Da, uključi test režim');
    expect(host.textContent).toContain('nije poznato');
    expect(host.textContent).toContain('ne zna se da li je test režim promenjen');
    expect(host.textContent).not.toContain('nije promenjen');
    expect(host.textContent).not.toContain('Test režim je isključen');
    expect(host.textContent).not.toContain('Svaki račun je pravi');
    expect(button('Uključi test režim')).toBeUndefined();
  });

  it('a 200 without a boolean trainingMode is no answer, not "off"', async () => {
    gateway.put.mockResolvedValue({ ok: true });
    await mount();
    await click('Uključi test režim');
    gateway.get.mockImplementation(async () => ({ something: 'else' }));
    await click('Da, uključi test režim');
    expect(host.textContent).toContain('nije jasan');
    expect(host.textContent).toContain('nije poznato');
    expect(host.textContent).not.toContain('Test režim je isključen');
  });

  it('a first read with a body that has no trainingMode shows an unknown state', async () => {
    await mount({ complianceMode: 'optional' });
    expect(host.textContent).toContain('nije poznato');
    expect(button('Uključi test režim')).toBeUndefined();
  });

  it('an unreadable state is not shown as "off"', async () => {
    await mount(new Error('Network Error'));
    expect(host.textContent).toContain('ne može se pročitati');
    expect(button('Uključi test režim')).toBeUndefined();
    expect(host.textContent).not.toContain('Test režim je isključen');
  });

  it('a paused test mode is told as paused, with real receipts going on', async () => {
    await mount({ ...OFF, trainingSuspended: true });
    expect(host.textContent).toContain('pauziran');
    expect(host.textContent).not.toContain('TEST REŽIM');
  });
});
