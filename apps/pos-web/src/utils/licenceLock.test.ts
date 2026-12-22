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
    expect(message).toContain('Licenca je blokirana. Obratite se menadžeru.');
    expect(message).not.toContain('Payment Required');
  });

  it('leaves other errors to the old rules', () => {
    expect(extractErrorMessage(failure(500, { message: 'Baza nije dostupna' }))).toBe(
      'Baza nije dostupna'
    );
    expect(extractErrorMessage(failure(500))).toBe('Greška servera (500)');
  });
});
