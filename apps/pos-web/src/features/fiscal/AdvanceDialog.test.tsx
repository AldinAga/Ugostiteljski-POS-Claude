import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { AdvanceDialog } from './AdvanceDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unknown503 = () =>
  Object.assign(new Error('503'), {
    isAxiosError: true,
    response: { status: 503, data: { error: 'LockStateUnknown', retryAfter: 5 } },
  });

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

function button(name: string): HTMLButtonElement {
  const match = [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === name
  );
  if (!match) throw new Error(`No button "${name}" in: ${document.body.textContent}`);
  return match as HTMLButtonElement;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

async function startIssuing() {
  await act(async () => {
    root.render(
      <AdvanceDialog
        mode="required"
        currency="RSD"
        locationId="loc-1"
        employeeId="emp-1"
        onClose={onClose}
      />
    );
  });
  const input = document.body.querySelector('input[type="text"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, '5000');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Dalje'));
  await click(button('Izdaj avans'));
}

describe('AdvanceDialog — the 503 LockStateUnknown wait', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    gateway.post.mockRejectedValue(unknown503());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('shows the retry number and an Otkaži button while it waits', async () => {
    await startIssuing();
    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Pokušavam ponovo 1/3');
    expect(button('Otkaži')).toBeTruthy();
  });

  it('Otkaži ends the wait: no further call, and the same key stays retryable', async () => {
    await startIssuing();
    await click(button('Otkaži'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('Pokušavam ponovo');
    // An unknown outcome keeps the retry button, so the same advance key can be sent again.
    expect(button('Pokušaj ponovo')).toBeTruthy();
  });

  it('closing the dialog mid-wait aborts the request and sends nothing more', async () => {
    await startIssuing();
    const signal = (gateway.post.mock.calls[0][2] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(false);

    await act(async () => root.unmount());
    expect(signal.aborted).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
  });
});
