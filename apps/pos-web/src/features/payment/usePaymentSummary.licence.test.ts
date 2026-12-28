/**
 * Under a licence lock a refused payment or void must say why in the cashier's words. The
 * gateway's 423 body is `{ error: 'Locked', ... }`: "Locked" is a technical label and used to be
 * shown as it was, because the body's `error` string was read before the lock was recognised.
 */
import { describe, expect, it } from 'vitest';
import { paymentErrorMessage } from './usePaymentSummary';

function failure(status: number, data: unknown) {
  return Object.assign(new Error(String(status)), {
    isAxiosError: true,
    response: { status, data },
  });
}

const locked = (reasonCode: string, extra: Record<string, unknown> = {}) =>
  failure(423, { error: 'Locked', reasonCode, ...extra });

describe('paymentErrorMessage under a licence lock', () => {
  it.each([
    ['ENTITLEMENT_SUSPENDED', {}, 'Licenca je blokirana: pretplata je suspendovana.'],
    ['ENTITLEMENT_EXPIRED', { plainExpiry: true }, 'Licenca je istekla.'],
    ['ENTITLEMENT_EXPIRED', { plainExpiry: false }, 'Licenca je blokirana: pretplata je otkazana.'],
    ['INSTALLATION_REVOKED', {}, 'Licenca je blokirana: ova kasa je opozvana.'],
    ['ENTITLEMENT_MISSING', {}, 'Ovaj restoran nema aktivnu licencu.'],
    ['SOMETHING_NEW', {}, 'Licenca je blokirana. Obratite se menadžeru.'],
  ])('a 423 %s %j says the licence reason, never the technical label', (code, extra, expected) => {
    for (const action of ['record', 'void'] as const) {
      const message = paymentErrorMessage(locked(code, extra), action, 'RSD').message;
      expect(message).toContain(expected);
      expect(message).not.toContain('Locked');
    }
  });

  it('says what did not happen: the payment was not recorded, or the void is not available', () => {
    const err = locked('ENTITLEMENT_SUSPENDED');
    expect(paymentErrorMessage(err, 'record', 'RSD').message).toContain(
      'Uplata nije evidentirana.'
    );
    expect(paymentErrorMessage(err, 'void', 'RSD').message).toContain(
      'Storniranje uplate trenutno nije dostupno.'
    );
  });

  it.each([
    ['subscription_expired', 'Licenca je istekla.'],
    ['no_entitlement', 'Ovaj restoran nema aktivnu licencu.'],
    ['licence_blocked', 'Licenca je blokirana.'],
    ['a_code_from_the_future', 'Licenca je blokirana.'],
  ])('a cloud 402 %s says the licence reason', (code, expected) => {
    const err = failure(402, { code, message: 'tekst servera koji se ne prikazuje' });
    const message = paymentErrorMessage(err, 'record', 'RSD').message;
    expect(message).toContain(expected);
    expect(message).not.toContain('tekst servera');
  });

  it('a 423 that is not the hard lock is not mistaken for a licence lock', () => {
    const err = failure(423, { error: 'Resource busy' });
    expect(paymentErrorMessage(err, 'record', 'RSD').message).toBe('Resource busy');
  });

  // The void answer may be the only thing lost (504, dropped connection): "nije uspelo" would
  // send the cashier to repeat a void that is already booked, or to believe the money stands.
  it.each([
    ['a dropped connection', Object.assign(new Error('Network Error'), { isAxiosError: true })],
    ['a 500', failure(500, { error: 'Internal' })],
    ['a 504 with an html body', failure(504, '<html>Gateway Time-out</html>')],
  ])('a void after %s does not claim it failed', (_name, err) => {
    const message = paymentErrorMessage(err, 'void', 'RSD').message;
    expect(message).toContain('nije sigurno da je uplata stornirana');
    expect(message).not.toContain('nije uspelo');
  });

  it('a recording after a 5xx keeps its retry wording: its idempotency key makes a repeat safe', () => {
    expect(paymentErrorMessage(failure(504, ''), 'record', 'RSD').message).toBe(
      'Naplata nije uspela. Pokušajte ponovo.'
    );
  });

  it('keeps the business refusals as they were', () => {
    const over = failure(409, { error: 'x', code: 'OVERPAYMENT', remainingMinor: 500 });
    expect(paymentErrorMessage(over, 'record', 'RSD').code).toBe('OVERPAYMENT');
    const closed = failure(409, { error: 'x', code: 'ORDER_CLOSED' });
    expect(paymentErrorMessage(closed, 'void', 'RSD').message).toContain('već zatvoren');
  });
});
