import { describe, expect, it } from 'vitest';
import { extractErrorMessage } from './errors';
import { licenceLockMessage, licenceLockOf } from './licenceLock';

const failure = (status: number, data?: unknown) => ({
  isAxiosError: true,
  response: { status, data },
});

describe('licenceLockOf', () => {
  it.each([
    ['subscription_expired', 'expired'],
    ['licence_blocked', 'suspended'],
    ['licence_blocked', 'revoked'],
    ['licence_blocked', 'cancelled'],
    ['licence_blocked', 'unknown'],
  ])('reads a 402 %s / %s from the cloud', (code, reason) => {
    expect(licenceLockOf(failure(402, { code, reason }))).toEqual({
      source: 'cloud',
      code,
      reason,
    });
  });

  it('reads no_entitlement, which carries no reason', () => {
    expect(licenceLockOf(failure(402, { code: 'no_entitlement' }))).toEqual({
      source: 'cloud',
      code: 'no_entitlement',
      reason: null,
    });
  });

  it('treats a 402 it does not recognise as a block, never as something to retry', () => {
    for (const data of [{ code: 'something_new' }, {}, undefined, 'plain text']) {
      expect(licenceLockOf(failure(402, data))).toMatchObject({ code: 'licence_blocked' });
    }
  });

  it('reads the gateway hard lock, but only its own 423 body', () => {
    expect(licenceLockOf(failure(423, { error: 'Locked', reasonCode: 'EXPIRED' }))).toEqual({
      source: 'gateway',
      code: 'licence_blocked',
      reason: null,
    });
    expect(licenceLockOf(failure(423, { error: 'Something else' }))).toBeNull();
    expect(licenceLockOf(failure(423))).toBeNull();
  });

  it.each([
    ['ENTITLEMENT_SUSPENDED', 'licence_blocked', 'suspended'],
    ['INSTALLATION_REVOKED', 'licence_blocked', 'revoked'],
    ['ENTITLEMENT_MISSING', 'no_entitlement', null],
    // A clock-rollback or offline-parent code is not told to the cashier: a plain block.
    ['CLOCK_TAMPER_SUSPECTED', 'licence_blocked', null],
    ['ENTITLEMENT_MISSING_OFFLINE', 'licence_blocked', null],
    ['SOMETHING_NEW', 'licence_blocked', null],
  ])('reads the gateway reasonCode %s as %s / %s', (reasonCode, code, reason) => {
    expect(licenceLockOf(failure(423, { error: 'Locked', reasonCode }))).toEqual({
      source: 'gateway',
      code,
      reason,
    });
  });

  describe('ENTITLEMENT_EXPIRED is told apart by plainExpiry (a cancelled subscription carries it too)', () => {
    const lockOf = (plainExpiry?: unknown) =>
      licenceLockOf(
        failure(423, {
          error: 'Locked',
          reasonCode: 'ENTITLEMENT_EXPIRED',
          ...(plainExpiry === undefined ? {} : { plainExpiry }),
        })
      );

    it('plainExpiry true is an expiry', () => {
      expect(lockOf(true)).toEqual({
        source: 'gateway',
        code: 'subscription_expired',
        reason: 'expired',
      });
    });

    it('plainExpiry false is a cancelled subscription, and the cashier is told so, not "renew"', () => {
      const lock = lockOf(false);
      expect(lock).toEqual({ source: 'gateway', code: 'licence_blocked', reason: 'cancelled' });
      const message = licenceLockMessage(lock!);
      expect(message).toContain('pretplata je otkazana');
      expect(message).toContain('Pozovite vlasnika');
      expect(message).not.toMatch(/istekla|obnovi/);
    });

    it.each([undefined, null, 'true', 1])(
      'a missing or non-boolean plainExpiry (%j) is a plain block, never "expired"',
      (plainExpiry) => {
        const lock = lockOf(plainExpiry);
        expect(lock).toEqual({ source: 'gateway', code: 'licence_blocked', reason: null });
        expect(licenceLockMessage(lock!)).not.toMatch(/istekla|obnovi/);
      }
    );
  });

  it('ignores every other failure', () => {
    expect(licenceLockOf(failure(401, { code: 'licence_blocked' }))).toBeNull();
    expect(licenceLockOf(failure(500, { code: 'licence_blocked' }))).toBeNull();
    expect(licenceLockOf(new Error('Network Error'))).toBeNull();
    expect(licenceLockOf(null)).toBeNull();
    expect(licenceLockOf(undefined)).toBeNull();
  });
});

describe('what the cashier is told', () => {
  it('names the licence state and what still works, without promising a view', () => {
    const expired = licenceLockMessage({
      source: 'cloud',
      code: 'subscription_expired',
      reason: 'expired',
    });
    const blocked = licenceLockMessage({
      source: 'cloud',
      code: 'licence_blocked',
      reason: 'suspended',
    });
    const none = licenceLockMessage({ source: 'cloud', code: 'no_entitlement', reason: null });

    expect(expired).toContain('Licenca je istekla');
    expect(blocked).toContain('Licenca je blokirana');
    expect(none).toContain('nema aktivnu licencu');
    for (const text of [expired, blocked, none]) {
      expect(text).toContain('naplatiti');
      expect(text).toContain('novi račun');
      expect(text).not.toMatch(/pregled/i);
    }
  });

  it('is what extractErrorMessage returns for a lock, in place of the body text and `error`', () => {
    const message = extractErrorMessage(
      failure(402, {
        code: 'licence_blocked',
        reason: 'suspended',
        message: 'Licenca je blokirana.',
        error: 'Payment Required',
      })
    );
    expect(message).toContain(
      'Licenca je blokirana: pretplata je suspendovana. Pozovite vlasnika.'
    );
    expect(message).not.toContain('Payment Required');
  });

  it('keeps the generic text when the block has no known reason', () => {
    expect(
      licenceLockMessage({ source: 'cloud', code: 'licence_blocked', reason: 'unknown' })
    ).toContain('Licenca je blokirana. Obratite se menadžeru.');
    expect(
      licenceLockMessage({ source: 'cloud', code: 'licence_blocked', reason: null })
    ).toContain('Licenca je blokirana. Obratite se menadžeru.');
  });

  it.each([
    ['ENTITLEMENT_SUSPENDED', 'pretplata je suspendovana'],
    ['INSTALLATION_REVOKED', 'ova kasa je opozvana'],
  ])(
    'tells the cashier a gateway 423 %s in plain words and keeps open bills payable',
    (code, why) => {
      const message = extractErrorMessage(
        failure(423, {
          error: 'Locked',
          message: 'Gateway je zaključan; dozvoljene su samo radnje sa liste.',
          reason: 'Interni razlog sa detaljima',
          reasonCode: code,
          allowlistedActions: ['payments.create'],
          requestedAction: 'unmapped_route',
          retryAfter: 60,
        })
      );
      expect(message).toContain(why);
      expect(message).toContain('Pozovite vlasnika');
      expect(message).toContain('Postojeći račun možete otvoriti i naplatiti');
      // Nothing internal reaches the screen.
      for (const leaked of [
        code,
        'Gateway je zaključan',
        'Interni razlog',
        'payments.create',
        'unmapped_route',
        'Locked',
      ]) {
        expect(message).not.toContain(leaked);
      }
    }
  );

  it('leaves other errors to the old rules', () => {
    expect(extractErrorMessage(failure(500, { message: 'Baza nije dostupna' }))).toBe(
      'Baza nije dostupna'
    );
    expect(extractErrorMessage(failure(500))).toBe('Greška servera (500)');
  });
});
