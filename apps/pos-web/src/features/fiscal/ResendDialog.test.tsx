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
import { clearApprovalAssertion, readApprovalAssertion } from '@/utils/approvalAssertion';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function doc(overrides: Partial<FiscalDocumentListItem> = {}): FiscalDocumentListItem {
  return {
    id: 'doc-1',
    tenant_id: 't',
    location_id: 'loc-1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 12000,
    invoice_number: null,
    verification_url: null,
    qr_code_base64: null,
    signature: null,
    tax_items: null,
    invoice_image_base64: null,
    sdc_date_time: null,
    referent_document_number: null,
    status: 'failed_terminal',
    attempt_count: 5,
    last_error: 'PFR nedostupan',
    next_attempt_at: null,
    created_at: '2026-12-26T10:00:00.000Z',
    completed_at: null,
    refundedBy: null,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);
async function click(label: string) {
  const b = button(label);
  if (!b) throw new Error(`No button ${label} in: ${host.textContent}`);
  await act(async () => b.click());
}
async function setValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
/** The row button and the dialog's confirm share a label: the dialog's is the last one drawn. */
const confirm = () =>
  [...host.querySelectorAll<HTMLButtonElement>('button')]
    .filter((b) => b.textContent === 'Pošalji ponovo')
    .at(-1)!;
async function clickConfirm() {
  await act(async () => confirm().click());
}
const pinInput = () => host.querySelector<HTMLInputElement>('input[aria-label="PIN supervizora"]')!;
const checkbox = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
async function tickCheckbox() {
  await act(async () => checkbox().click());
}

async function render(permissions: string[], documents: FiscalDocumentListItem[]) {
  gateway.get.mockImplementation(async () => ({ documents }));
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

beforeEach(() => {
  localStorage.clear();
  clearApprovalAssertion();
  cloud.get.mockReset();
  cloud.post.mockReset();
  gateway.get.mockReset();
  gateway.post.mockReset();
  __resetComplianceModeCacheForTests();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('"Pošalji ponovo" for a receipt the PFR never took', () => {
  it.each([
    ['a succeeded sale', { status: 'succeeded' as const, invoice_number: 'A-1' }],
    ['a receipt still waiting', { status: 'failed_retryable' as const }],
    ['a given-up storno', { transaction_type: 'Refund' as const }],
    ['a given-up copy', { invoice_type: 'Copy' as const }],
  ])('is not offered for %s', async (_name, over) => {
    await render(['pos.payments.refund'], [doc(over)]);
    expect(button('Pošalji ponovo')).toBeUndefined();
  });

  it('is not offered without the refund permission', async () => {
    await render(['pos.fiscal.copy'], [doc()]);
    expect(button('Pošalji ponovo')).toBeUndefined();
  });

  it('is offered for a given-up sale, and the confirm button waits for the device check AND the PIN', async () => {
    await render(['pos.payments.refund'], [doc()]);
    await click('Pošalji ponovo');
    expect(host.textContent).toContain('Proverite na PFR uređaju da račun nije već izdat');
    expect(confirm().disabled).toBe(true);
    await setValue(pinInput(), '4821');
    expect(confirm().disabled).toBe(true); // PIN alone is not enough
    await tickCheckbox();
    expect(confirm().disabled).toBe(false);
    await setValue(pinInput(), '48');
    expect(confirm().disabled).toBe(true); // too short a PIN again
  });

  it('asks the cloud for an approval for THIS document, resends with it, then forgets it', async () => {
    cloud.post.mockResolvedValue({ approval: 'signed-approval', expiresAt: 'x' });
    let headerSeen: string | null = 'unset';
    gateway.post.mockImplementation(async () => {
      headerSeen = readApprovalAssertion();
      return { document: doc({ status: 'failed_retryable' }) };
    });
    await render(['pos.payments.refund'], [doc()]);
    await click('Pošalji ponovo');
    await tickCheckbox();
    await setValue(pinInput(), '4821');
    await clickConfirm();

    expect(cloud.post).toHaveBeenCalledWith('/auth/approval-assertion', {
      pin: '4821',
      documentId: 'doc-1',
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(gateway.post).toHaveBeenCalledWith('/fiscal/invoices/doc-1/resend', {
      employeeId: 'emp-1',
    });
    expect(headerSeen).toBe('signed-approval');
    expect(readApprovalAssertion()).toBeNull();
    expect(host.textContent).toContain('vraćen u red');
    expect(host.innerHTML).not.toContain('4821');
  });

  it('a refused PIN sends nothing to the gateway', async () => {
    cloud.post.mockRejectedValue(
      Object.assign(new Error('x'), { isAxiosError: true, response: { status: 403, data: {} } })
    );
    await render(['pos.payments.refund'], [doc()]);
    await click('Pošalji ponovo');
    await tickCheckbox();
    await setValue(pinInput(), '4821');
    await clickConfirm();
    expect(gateway.post).not.toHaveBeenCalled();
    expect(host.textContent).toContain('PIN nije prihvaćen');
    expect(host.textContent).not.toContain('vraćen u red');
  });

  it('shows the gateway reason when it answers 409 (already queued) and does not claim success', async () => {
    cloud.post.mockResolvedValue({ approval: 'signed-approval', expiresAt: 'x' });
    gateway.post.mockRejectedValue(
      Object.assign(new Error('conflict'), {
        response: {
          status: 409,
          data: { error: 'Račun je već vraćen u red za slanje.', code: 'ALREADY_QUEUED' },
        },
      })
    );
    await render(['pos.payments.refund'], [doc()]);
    await click('Pošalji ponovo');
    await tickCheckbox();
    await setValue(pinInput(), '4821');
    await clickConfirm();
    expect(host.textContent).toContain('Račun je već vraćen u red za slanje.');
    expect(host.textContent).not.toContain('šalje se sam');
    expect(readApprovalAssertion()).toBeNull();
  });
});
