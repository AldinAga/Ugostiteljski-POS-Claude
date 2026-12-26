import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { RecentReceipts } from './RecentReceipts';
import { __resetComplianceModeCacheForTests } from '@/services/fiscal';
import type { FiscalDocumentListItem } from '@/services/fiscal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALL = ['pos.payments.refund', 'pos.fiscal.copy', 'pos.fiscal.advance'];

function doc(overrides: Partial<FiscalDocumentListItem> = {}): FiscalDocumentListItem {
  return {
    id: 'doc-1',
    tenant_id: 't',
    location_id: 'loc-1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 12000,
    invoice_number: 'ABCD-1',
    verification_url: null,
    qr_code_base64: null,
    signature: null,
    tax_items: null,
    invoice_image_base64: null,
    sdc_date_time: '2026-12-08T10:00:00.000Z',
    referent_document_number: null,
    status: 'succeeded',
    attempt_count: 1,
    last_error: null,
    next_attempt_at: null,
    created_at: '2026-12-08T10:00:00.000Z',
    completed_at: '2026-12-08T10:00:01.000Z',
    refundedBy: null,
    ...overrides,
  };
}

const REFUND_ROW = doc({
  id: 'r1',
  transaction_type: 'Refund',
  invoice_number: 'ST-1',
  referent_document_number: 'ABCD-1',
  payments: [{ paymentType: 'Cash', amountMinor: 12000 }],
});

let host: HTMLDivElement;
let root: Root;
let mode: 'required' | 'optional';
let listed: FiscalDocumentListItem[];
let movements: Array<{ id: string; type: string; note: string }>;
let movementsFail: boolean;

async function mount(permissions: string[] = ALL) {
  await act(async () => {
    root.render(
      <RecentReceipts
        locationId="loc-1"
        currency="RSD"
        employeeId="emp-1"
        permissions={permissions}
      />
    );
  });
}

function button(label: string | RegExp): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    typeof label === 'string' ? b.textContent === label : label.test(b.textContent ?? '')
  );
}

async function click(label: string | RegExp) {
  const b = button(label);
  if (!b) throw new Error(`No button ${label} in: ${host.textContent}`);
  await act(async () => {
    b.click();
  });
}

function typeAmount(value: string) {
  const input = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  return act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function startAdvance() {
  await click('Novi avans');
  await typeAmount('100');
  await click('Dalje');
  await click('Izdaj avans');
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mode = 'required';
  listed = [doc()];
  movements = [];
  movementsFail = false;
  gateway.get.mockReset();
  gateway.post.mockReset();
  cloud.get.mockReset();
  cloud.post.mockReset();
  __resetComplianceModeCacheForTests();
  gateway.get.mockImplementation(async (url: string) =>
    url === '/fiscal/profiles'
      ? { profiles: [], effectiveComplianceMode: mode }
      : { documents: listed }
  );
  cloud.get.mockImplementation(async (url: string) => {
    if (url === '/payments/cash-sessions') return { items: [{ id: 'shift-1', status: 'open' }] };
    if (url === '/payments/cash-sessions/shift-1/movements') {
      if (movementsFail) throw new Error('offline');
      return { items: movements };
    }
    throw new Error(`unexpected cloud GET ${url}`);
  });
  cloud.post.mockResolvedValue({});
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('advance retry in REQUIRED mode (a network error is unknown, never blocked)', () => {
  it('shows unknown with a retry that reuses the same advance key', async () => {
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await mount();
    await startAdvance();
    const outcome = host.querySelector('[data-outcome]');
    expect(outcome?.getAttribute('data-outcome')).toBe('unknown');
    expect(host.textContent).not.toContain('Uplata je evidentirana');

    gateway.post.mockResolvedValueOnce({ document: doc({ id: 'a1', invoice_type: 'Advance' }) });
    await click('Pokušaj ponovo');
    expect(gateway.post).toHaveBeenCalledTimes(2);
    expect(gateway.post.mock.calls[1][1].orderId).toBe(gateway.post.mock.calls[0][1].orderId);
  });

  it('closing and reopening after an unknown outcome keeps the key and warns', async () => {
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await mount();
    await startAdvance();
    await click('Zatvori');
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await click('Novi avans');
    expect(host.textContent).toContain('moguće da je avans već izdat');
    gateway.post.mockResolvedValueOnce({ document: doc({ id: 'a1', invoice_type: 'Advance' }) });
    await click('Pokušaj ponovo');
    expect(gateway.post.mock.calls[1][1].orderId).toBe(gateway.post.mock.calls[0][1].orderId);
    // The same amount is re-sent: a changed amount under the same key would be a different advance.
    expect(gateway.post.mock.calls[1][1].totalAmountMinor).toBe(
      gateway.post.mock.calls[0][1].totalAmountMinor
    );
  });

  it('a retry that ends definitively clears the kept draft: the next advance is a new one', async () => {
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await mount();
    await startAdvance();
    await click('Zatvori');
    await click('Novi avans');
    gateway.post.mockResolvedValueOnce({ document: doc({ id: 'a1', invoice_type: 'Advance' }) });
    await click('Pokušaj ponovo');
    await click('Zatvori');
    gateway.post.mockResolvedValue({ document: doc({ id: 'a2', invoice_type: 'Advance' }) });
    await startAdvance();
    expect(gateway.post.mock.calls[2][1].orderId).not.toBe(gateway.post.mock.calls[0][1].orderId);
  });

  it('a definitive outcome frees the key: the next advance is a new one', async () => {
    gateway.post.mockResolvedValue({ document: doc({ id: 'a1', invoice_type: 'Advance' }) });
    await mount();
    await startAdvance();
    await click('Zatvori');
    await startAdvance();
    expect(gateway.post.mock.calls[1][1].orderId).not.toBe(gateway.post.mock.calls[0][1].orderId);
  });

  it('a pending advance is listed as waiting for fiscalization, not only in the banner', async () => {
    listed = [doc({ id: 'a1', invoice_type: 'Advance', status: 'pending', invoice_number: null })];
    await mount();
    expect(host.textContent).toContain('Avans — čeka fiskalizaciju');
  });
});

describe('cash-out of a storno is a persistent, idempotent action on the refund row', () => {
  beforeEach(() => {
    listed = [REFUND_ROW];
  });

  it('offers the payout on a succeeded cash refund row, and records it once', async () => {
    await mount();
    expect(host.textContent).toContain('Povraćaj novca nije evidentiran.');
    expect(cloud.post).not.toHaveBeenCalled();
    await act(async () => {
      button('Isplati gotovinu iz kase')!.click();
      button('Isplati gotovinu iz kase')?.click();
    });
    expect(cloud.post).toHaveBeenCalledTimes(1);
    expect(cloud.post).toHaveBeenCalledWith('/payments/cash-sessions/shift-1/movements', {
      type: 'refund',
      amountMinor: 12000,
      employeeId: 'emp-1',
      note: 'Storno računa ST-1 [r1]',
      idempotencyKey: 'fiscal-refund-cashout:r1',
    });
    expect(host.textContent).toContain('Povraćaj novca evidentiran.');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
  });

  it('shows it as recorded (no button) when the open shift already holds a movement for that storno', async () => {
    movements = [{ id: 'm1', type: 'refund', note: 'Storno računa ST-1 [r1]' }];
    await mount();
    expect(host.textContent).toContain('Povraćaj novca evidentiran.');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
  });

  it('does not repost after a lost response: the retry re-checks the shift first', async () => {
    cloud.post.mockImplementationOnce(async () => {
      // The movement landed but the answer was lost.
      movements = [{ id: 'm1', type: 'refund', note: 'Storno računa ST-1 [r1]' }];
      throw new Error('timeout');
    });
    await mount();
    await click('Isplati gotovinu iz kase');
    expect(host.textContent).toContain('Povraćaj novca nije evidentiran');
    await click('Isplati gotovinu iz kase');
    expect(cloud.post).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Povraćaj novca evidentiran.');
  });

  it('a payout recorded earlier on this till stays recorded when its shift is no longer open', async () => {
    localStorage.setItem('pos.fiscal.cashout.r1', 'cash');
    cloud.get.mockImplementation(async () => ({ items: [] }));
    await mount();
    expect(host.textContent).toContain('Povraćaj novca evidentiran.');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    expect(cloud.post).not.toHaveBeenCalled();
  });

  it('when the shift cannot be read it says it does not know and offers no payout', async () => {
    movementsFail = true;
    await mount();
    expect(host.textContent).toContain('Ne znamo da li je povraćaj novca evidentiran.');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    movementsFail = false;
    await click('Proveri ponovo');
    expect(button('Isplati gotovinu iz kase')).toBeDefined();
  });

  it('is not offered for a storno that is still pending', async () => {
    listed = [{ ...REFUND_ROW, status: 'pending', invoice_number: null }];
    await mount();
    expect(host.textContent).not.toContain('Povraćaj novca nije evidentiran.');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
  });

  it('is hidden without pos.payments.refund', async () => {
    await mount(['pos.fiscal.copy']);
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
  });
});

describe('unknown outcome of copy/storno: check the list, and warn on reopen', () => {
  it('"Proveri listu" refreshes and says whether a copy appeared', async () => {
    gateway.post.mockRejectedValue(new Error('Network Error'));
    await mount();
    await click('Kopija');
    await click('Izdaj kopiju');
    expect(host.querySelector('[data-outcome="unknown"]')).not.toBeNull();

    await click('Proveri listu');
    expect(host.textContent).toContain('Kopija nije pronađena u listi.');

    listed = [doc(), doc({ id: 'c1', invoice_type: 'Copy', referent_document_number: 'ABCD-1' })];
    await click('Proveri listu');
    expect(host.textContent).toContain('Kopija je pronađena u listi.');
  });

  it('reopening the same document after an unknown outcome warns it may already exist', async () => {
    gateway.post.mockRejectedValue(new Error('Network Error'));
    await mount();
    await click('Kopija');
    await click('Izdaj kopiju');
    await click('Zatvori');
    await click('Kopija');
    expect(host.textContent).toContain('Moguće da je kopija već izdata — osvežite listu.');
  });

  it('the same warning protects a storno', async () => {
    gateway.post.mockRejectedValue(new Error('Network Error'));
    await mount();
    await click('Storno');
    await click('Storniraj');
    await click('Zatvori');
    await click('Storno');
    expect(host.textContent).toContain('Moguće da je storno već izdat — osvežite listu.');
  });

  // A refusal of the SECOND request says nothing about the first, which may have been issued. A
  // licence-lock 423 used to read "Nije izdato" and clear the warning, inviting a duplicate.
  const licenceLocked = () =>
    Object.assign(new Error('423'), {
      isAxiosError: true,
      response: {
        status: 423,
        data: { error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true },
      },
    });

  it.each([
    ['Kopija', 'Izdaj kopiju', 'kopija'],
    ['Storno', 'Storniraj', 'storno'],
  ])(
    'a licence lock on the retry of an unknown %s stays unknown and keeps the warning',
    async (open, issue, noun) => {
      gateway.post
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockRejectedValue(licenceLocked());
      await mount();
      await click(open);
      await click(issue);
      await click('Zatvori');
      await click(open);
      await click(issue);
      expect(host.querySelector('[data-outcome="unknown"]')).not.toBeNull();
      expect(host.textContent).not.toContain('Nije izdato');
      await click('Zatvori');
      await click(open);
      expect(host.textContent).toContain(`Moguće da je ${noun}`);
    }
  );
});

describe('dialog accessibility', () => {
  let lastEvent: KeyboardEvent;
  const key = (target: Element, k: string, shiftKey = false) =>
    act(async () => {
      lastEvent = new KeyboardEvent('keydown', {
        key: k,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(lastEvent);
    });

  it('moves focus into the dialog, closes on Escape and gives focus back to the opener', async () => {
    await mount();
    const opener = button('Storno')!;
    opener.focus();
    await click('Storno');
    const dialog = host.querySelector('[role="dialog"]')!;
    expect(dialog.contains(document.activeElement)).toBe(true);

    await key(document.activeElement!, 'Escape');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button('Storno'));
  });

  it('keeps Tab inside the dialog (wraps last -> first, and first -> last with Shift)', async () => {
    await mount();
    await click('Storno');
    const dialog = host.querySelector('[role="dialog"]')!;
    const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled])')];
    expect(focusable.length).toBeGreaterThan(1);
    focusable[focusable.length - 1].focus();
    await key(document.activeElement!, 'Tab');
    // preventDefault matters: without it the browser would still move focus out after ours.
    expect(lastEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusable[0]);
    await key(document.activeElement!, 'Tab', true);
    expect(document.activeElement).toBe(focusable[focusable.length - 1]);
  });

  it('does not close on Escape while a request is in flight', async () => {
    let finish!: (v: unknown) => void;
    gateway.post.mockReturnValue(new Promise((r) => (finish = r)));
    await mount();
    await click('Kopija');
    await click('Izdaj kopiju');
    await key(document.activeElement ?? host, 'Escape');
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => finish({ document: doc({ id: 'c1', invoice_type: 'Copy' }) }));
  });

  it('ties the refund-ineligibility reason to the row buttons with aria-describedby', async () => {
    listed = [doc({ refundedBy: 'r1' })];
    await mount();
    const copy = button('Kopija')!;
    const id = copy.getAttribute('aria-describedby');
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)?.textContent).toContain('Račun je već storniran.');
  });
});
