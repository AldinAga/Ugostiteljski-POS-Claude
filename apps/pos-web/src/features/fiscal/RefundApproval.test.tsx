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

let host: HTMLDivElement;
let root: Root;

const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);
async function click(label: string) {
  const b = button(label);
  if (!b) throw new Error(`No button ${label} in: ${host.textContent}`);
  await act(async () => b.click());
}
const pinInput = () => host.querySelector<HTMLInputElement>('input[aria-label="PIN supervizora"]');
async function typePin(value: string) {
  const input = pinInput();
  if (!input) throw new Error(`No PIN field in: ${host.textContent}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** The gateway profile read the dialog uses to decide whether a supervisor is needed. */
function profiles(threshold: number | undefined | 'fail') {
  gateway.get.mockImplementation(async (url: string) => {
    if (url === '/fiscal/profiles') {
      if (threshold === 'fail') throw new Error('Network Error');
      return {
        profiles: [],
        effectiveComplianceMode: 'optional',
        ...(threshold === undefined ? {} : { stornoApprovalThresholdMinor: threshold }),
      };
    }
    return { documents: [doc()] };
  });
}

async function openRefund() {
  await act(async () => {
    root.render(
      <RecentReceipts
        locationId="loc-1"
        currency="RSD"
        employeeId="emp-1"
        permissions={['pos.payments.refund']}
      />
    );
  });
  await click('Storno');
}

const cloudError = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error('request failed'), { isAxiosError: true, response: { status, data } });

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

describe('Storno supervisor approval (till)', () => {
  it('asks for a supervisor PIN when the total exceeds the threshold, and Storniraj waits for it', async () => {
    profiles(0);
    await openRefund();
    expect(host.textContent).toContain('Unesite PIN supervizora');
    expect(pinInput()).not.toBeNull();
    expect(button('Storniraj')!.disabled).toBe(true);
    await typePin('48');
    expect(button('Storniraj')!.disabled).toBe(true);
    await typePin('4821');
    expect(button('Storniraj')!.disabled).toBe(false);
  });

  it('sends the PIN to the cloud for THIS document, then the storno with the approval, then forgets both', async () => {
    profiles(0);
    cloud.post.mockResolvedValue({ approval: 'signed-approval', expiresAt: 'x' });
    let headerSeen: string | null = 'unset';
    gateway.post.mockImplementation(async () => {
      headerSeen = readApprovalAssertion();
      return { document: doc({ id: 'r1', invoice_number: 'ST-1' }) };
    });
    await openRefund();
    await typePin('4821');
    await click('Storniraj');

    expect(cloud.post).toHaveBeenCalledWith('/auth/approval-assertion', {
      pin: '4821',
      documentId: 'doc-1',
    });
    expect(gateway.post).toHaveBeenCalledWith('/fiscal/invoices/doc-1/refund', {
      employeeId: 'emp-1',
    });
    expect(headerSeen).toBe('signed-approval');
    expect(readApprovalAssertion()).toBeNull();
    expect(host.textContent).toContain('Storno račun izdat.');
    expect(host.innerHTML).not.toContain('4821');
  });

  it('does not ask when the total does not exceed the threshold', async () => {
    profiles(12000);
    gateway.post.mockResolvedValue({ document: doc({ id: 'r1' }) });
    await openRefund();
    expect(pinInput()).toBeNull();
    await click('Storniraj');
    expect(cloud.post).not.toHaveBeenCalled();
    expect(gateway.post).toHaveBeenCalledTimes(1);
  });

  it('an older gateway that reports no threshold keeps the old flow (it cannot enforce one either)', async () => {
    profiles(undefined);
    gateway.post.mockResolvedValue({ document: doc({ id: 'r1' }) });
    await openRefund();
    expect(pinInput()).toBeNull();
  });

  it('asks for the PIN when the threshold cannot be read (fail closed)', async () => {
    profiles('fail');
    await openRefund();
    expect(pinInput()).not.toBeNull();
  });

  it('a refused PIN shows why, sends no storno, clears the field and lets the cashier try again', async () => {
    profiles(0);
    cloud.post.mockRejectedValue(
      cloudError(403, { code: 'APPROVAL_REFUSED', message: 'whatever the server said' })
    );
    await openRefund();
    await typePin('1111');
    await click('Storniraj');

    expect(host.textContent).toContain('PIN nije prihvaćen ili ta osoba ne može da odobri storno.');
    expect(gateway.post).not.toHaveBeenCalled();
    expect(pinInput()!.value).toBe('');
    expect(button('Storniraj')).toBeDefined(); // not "attempted": nothing was sent to the gateway
    expect(readApprovalAssertion()).toBeNull();
  });

  it('a locked terminal shows the server message (PIN_LOCKED, 429)', async () => {
    profiles(0);
    cloud.post.mockRejectedValue(
      cloudError(429, {
        code: 'PIN_LOCKED',
        message: 'Previše pogrešnih PIN-ova. Pokušajte ponovo za 1 min.',
      })
    );
    await openRefund();
    await typePin('1111');
    await click('Storniraj');
    expect(host.textContent).toContain('Previše pogrešnih PIN-ova. Pokušajte ponovo za 1 min.');
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it.each([
    ['no answer at all (WAN down)', new Error('Network Error')],
    ['a 502 from the gateway proxy', cloudError(502, {})],
    ['a 503', cloudError(503, { message: 'unavailable' })],
  ])(
    'cloud unreachable (%s): refused with the offline message, never a fake success',
    async (_n, err) => {
      profiles(0);
      cloud.post.mockRejectedValue(err);
      await openRefund();
      await typePin('4821');
      await click('Storniraj');
      expect(host.textContent).toContain('Odobrenje supervizora nije moguće bez veze sa oblakom.');
      expect(gateway.post).not.toHaveBeenCalled();
      expect(host.textContent).not.toContain('Storno račun izdat.');
    }
  );

  it('if the gateway still says the approval is required (stale threshold), it asks for the PIN and allows a retry', async () => {
    profiles(12000); // the till believes nothing is needed
    gateway.post.mockRejectedValueOnce(
      cloudError(403, {
        code: 'APPROVAL_REQUIRED',
        error: 'Za ovaj storno je potrebno odobrenje supervizora.',
      })
    );
    await openRefund();
    await click('Storniraj');

    expect(host.textContent).toContain('Za ovaj storno je potrebno odobrenje supervizora.');
    expect(pinInput()).not.toBeNull();
    expect(button('Storniraj')).toBeDefined();
  });

  it('clears the approval after the call even when the gateway refuses it', async () => {
    profiles(0);
    cloud.post.mockResolvedValue({ approval: 'signed-approval', expiresAt: 'x' });
    gateway.post.mockRejectedValue(
      cloudError(403, { code: 'APPROVAL_INVALID', error: 'Odobrenje supervizora nije važeće.' })
    );
    await openRefund();
    await typePin('4821');
    await click('Storniraj');
    expect(readApprovalAssertion()).toBeNull();
  });
});
