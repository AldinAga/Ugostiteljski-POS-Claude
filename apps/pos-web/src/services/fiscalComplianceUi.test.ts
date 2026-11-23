import { describe, expect, it } from 'vitest';
import { resolveFiscalUiOutcome, resolveFiscalUiOutcomeForError } from './fiscalComplianceUi';
import type { FiscalDocument } from './fiscal';

function makeDocument(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  return {
    id: 'doc-1',
    tenant_id: 't1',
    location_id: 'l1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 1000,
    invoice_number: null,
    verification_url: null,
    qr_code_base64: null,
    signature: null,
    tax_items: null,
    invoice_image_base64: null,
    sdc_date_time: null,
    referent_document_number: null,
    status: 'pending',
    attempt_count: 1,
    last_error: null,
    next_attempt_at: null,
    created_at: '2026-08-18T10:00:00.000Z',
    completed_at: null,
    ...overrides,
  };
}

describe('resolveFiscalUiOutcome — required vs optional mode must diverge on genuine failure', () => {
  it('required mode + failed_terminal: blocks the UI (fail-closed)', () => {
    const document = makeDocument({ status: 'failed_terminal' });
    const outcome = resolveFiscalUiOutcome('required', document);

    expect(outcome.kind).toBe('blocked');
    expect(outcome.blocked).toBe(true);
  });

  it("optional mode + failed_terminal: does NOT block, stays best-effort (today's behavior)", () => {
    const document = makeDocument({ status: 'failed_terminal' });
    const outcome = resolveFiscalUiOutcome('optional', document);

    expect(outcome.kind).toBe('retry-later');
    expect(outcome.blocked).toBe(false);
  });

  it.each(['optional', 'disabled'] as const)(
    '%s mode + failed_terminal: says plainly that no invoice was issued, never "naknadno"',
    (mode) => {
      const outcome = resolveFiscalUiOutcome(mode, makeDocument({ status: 'failed_terminal' }));

      // Nothing retries a terminal document, so promising a later invoice would be untrue.
      expect(outcome).toMatchObject({
        kind: 'retry-later',
        blocked: false,
        message: 'Fiskalni račun nije izdat. Izdajte ga ručno.',
      });
    }
  );

  it('optional mode + failed_retryable keeps the "naknadno" message -- the worker will retry it', () => {
    const outcome = resolveFiscalUiOutcome(
      'optional',
      makeDocument({ status: 'failed_retryable' })
    );

    expect(outcome.message).toBe('Fiskalni račun će biti izdat naknadno.');
  });

  it('disabled mode + failed_terminal: does NOT block either', () => {
    const document = makeDocument({ status: 'failed_terminal' });
    const outcome = resolveFiscalUiOutcome('disabled', document);

    expect(outcome.blocked).toBe(false);
  });

  it('required mode + failed_retryable: does NOT block -- the gateway worker will still retry', () => {
    const document = makeDocument({ status: 'failed_retryable' });
    const outcome = resolveFiscalUiOutcome('required', document);

    expect(outcome.kind).toBe('retry-later');
    expect(outcome.blocked).toBe(false);
  });

  it('required mode + pending: does NOT block', () => {
    const document = makeDocument({ status: 'pending' });
    const outcome = resolveFiscalUiOutcome('required', document);

    expect(outcome.blocked).toBe(false);
  });

  it('required mode + succeeded: success outcome, not blocked, in both modes', () => {
    const document = makeDocument({
      status: 'succeeded',
      invoice_number: 'INV-1',
      verification_url: 'https://x',
    });

    const required = resolveFiscalUiOutcome('required', document);
    const optional = resolveFiscalUiOutcome('optional', document);

    expect(required).toMatchObject({ kind: 'success', blocked: false, invoiceNumber: 'INV-1' });
    expect(optional).toMatchObject({ kind: 'success', blocked: false, invoiceNumber: 'INV-1' });
  });
});

describe('resolveFiscalUiOutcomeForError — required vs optional mode must diverge when the gateway call itself fails', () => {
  it('required mode: blocks, since we cannot assume the failure is safely retryable', () => {
    const outcome = resolveFiscalUiOutcomeForError('required');

    expect(outcome.kind).toBe('blocked');
    expect(outcome.blocked).toBe(true);
  });

  it('optional mode: does not block, same auto-continue banner as before', () => {
    const outcome = resolveFiscalUiOutcomeForError('optional');

    expect(outcome.kind).toBe('retry-later');
    expect(outcome.blocked).toBe(false);
  });

  it('disabled mode: does not block', () => {
    const outcome = resolveFiscalUiOutcomeForError('disabled');

    expect(outcome.blocked).toBe(false);
  });
});
