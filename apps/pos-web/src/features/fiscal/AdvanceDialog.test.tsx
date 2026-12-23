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
const onDraft = vi.fn();
const onRelease = vi.fn();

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
        onDraft={onDraft}
        onRelease={onRelease}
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

  it('every try carries the same advance key (orderId), so a retry can never be a second advance', async () => {
    await startIssuing();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(gateway.post).toHaveBeenCalledTimes(2);
    const keys = gateway.post.mock.calls.map((c) => (c[1] as { orderId: string }).orderId);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  });

  it('hands the key to the owner BEFORE the request leaves, and releases it only on a definitive answer', async () => {
    gateway.post.mockImplementation(() => new Promise(() => {}));
    await startIssuing();
    // The request is in flight and has not answered: the draft is already out, nothing released.
    expect(onDraft).toHaveBeenCalledTimes(1);
    expect(onDraft.mock.calls[0][0]).toMatchObject({ amountText: '5000', paymentType: 'Cash' });
    expect(onDraft.mock.calls[0][0].key).toBe(
      (gateway.post.mock.calls[0][1] as { orderId: string }).orderId
    );
  });

  describe('refusal of a request (401, 423 ...)', () => {
    const refused = () =>
      Object.assign(new Error('401'), { isAxiosError: true, response: { status: 401, data: {} } });

    it('on a RESUMED draft stays unknown and keeps the key (the earlier request may be issued)', async () => {
      gateway.post.mockRejectedValue(refused());
      await act(async () => {
        root.render(
          <AdvanceDialog
            mode="required"
            currency="RSD"
            locationId="loc-1"
            employeeId="emp-1"
            initial={{ key: 'k-1', amountText: '5000', paymentType: 'Cash' }}
            onDraft={onDraft}
            onRelease={onRelease}
            onClose={onClose}
          />
        );
      });
      await click(button('Pokušaj ponovo'));
      expect(gateway.post.mock.calls[0][1].orderId).toBe('k-1');
      expect(document.body.querySelector('[data-outcome="unknown"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('Nije izdato');
      expect(onRelease).not.toHaveBeenCalled();
    });

    // required mode turns a licence-lock 423 into 'blocked' (a verdict for a sale); on a draft whose
    // earlier request may have been issued it must stay unknown too, or the key is released and the
    // next advance can be a duplicate.
    it('a licence lock (423) on a RESUMED draft stays unknown and keeps the key', async () => {
      gateway.post.mockRejectedValue(
        Object.assign(new Error('423'), {
          isAxiosError: true,
          response: {
            status: 423,
            data: { error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true },
          },
        })
      );
      await act(async () => {
        root.render(
          <AdvanceDialog
            mode="required"
            currency="RSD"
            locationId="loc-1"
            employeeId="emp-1"
            initial={{ key: 'k-1', amountText: '5000', paymentType: 'Cash' }}
            onDraft={onDraft}
            onRelease={onRelease}
            onClose={onClose}
          />
        );
      });
      await click(button('Pokušaj ponovo'));
      expect(document.body.querySelector('[data-outcome="unknown"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('Nije izdato');
      expect(onRelease).not.toHaveBeenCalled();
      expect(button('Pokušaj ponovo')).toBeTruthy();
    });

    it('on a fresh attempt is definitive: nothing was issued, the key is released', async () => {
      gateway.post.mockRejectedValue(refused());
      await startIssuing();
      expect(onRelease).toHaveBeenCalledTimes(1);
      expect(onRelease).toHaveBeenCalledWith(onDraft.mock.calls[0][0].key);
    });

    async function renderResumed() {
      await act(async () => {
        root.render(
          <AdvanceDialog
            mode="required"
            currency="RSD"
            locationId="loc-1"
            employeeId="emp-1"
            initial={{ key: 'k-1', amountText: '5000', paymentType: 'Cash' }}
            onDraft={onDraft}
            onRelease={onRelease}
            onClose={onClose}
          />
        );
      });
    }

    it('a draft the gateway keeps refusing is freed only by an explicit, confirmed discard', async () => {
      gateway.post.mockRejectedValue(refused());
      await renderResumed();
      await click(button('Pokušaj ponovo'));
      expect(onRelease).not.toHaveBeenCalled();

      await click(button('Odbaci pokušaj'));
      // The confirmation asks first; nothing is released yet, and "Nazad" backs out.
      expect(document.body.textContent).toContain('Nedavni računi');
      expect(onRelease).not.toHaveBeenCalled();
      await click(button('Nazad'));
      expect(onRelease).not.toHaveBeenCalled();
      expect(button('Odbaci pokušaj')).toBeTruthy();

      await click(button('Odbaci pokušaj'));
      await click(button('Da, odbaci pokušaj'));
      expect(onRelease).toHaveBeenCalledWith('k-1');
      expect(onClose).toHaveBeenCalledWith(null);
    });

    it('a fresh dialog nothing was sent from offers no discard', async () => {
      await act(async () => {
        root.render(
          <AdvanceDialog
            mode="required"
            currency="RSD"
            locationId="loc-1"
            employeeId="emp-1"
            onDraft={onDraft}
            onRelease={onRelease}
            onClose={onClose}
          />
        );
      });
      expect(() => button('Odbaci pokušaj')).toThrow();
    });
  });

  it('closing the dialog mid-wait does NOT stop the attempts (the key must not be lost)', async () => {
    await startIssuing();
    await act(async () => root.unmount());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(gateway.post).toHaveBeenCalledTimes(2);
  });

  it('offers no Otkaži once the next request is on its way', async () => {
    gateway.post
      .mockRejectedValueOnce(unknown503())
      .mockImplementationOnce(() => new Promise(() => {}));
    await startIssuing();
    expect(button('Otkaži')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(gateway.post).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('Pokušavam ponovo 1/3');
    expect(
      [...document.body.querySelectorAll('button')].map((b) => b.textContent?.trim())
    ).not.toContain('Otkaži');
  });

  it('focus stays inside the dialog while it works (the submit button turns disabled)', async () => {
    gateway.post.mockImplementation(() => new Promise(() => {}));
    await startIssuing();
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('Escape cancels the wait like Otkaži, from wherever focus is', async () => {
    await startIssuing();
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(button('Pokušaj ponovo')).toBeTruthy();
  });
});
