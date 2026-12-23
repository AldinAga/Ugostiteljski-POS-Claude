import { beforeEach, describe, expect, it } from 'vitest';
import { REASON_TEXTS, normalizeReason, type LicenceReason } from './reasonTexts';
import {
  licenceLockCode,
  licenceLockMessage,
  licenceLockReason,
  raiseLicenceLock,
  setLicenceLock,
  getLicenceReason,
} from './licenceLock';

const TABLE: Array<[string, LicenceReason, string]> = [
  ['expired', 'expired', 'Licenca je istekla'],
  ['suspended', 'suspended', 'Licenca je suspendovana'],
  ['revoked', 'revoked', 'Licenca je opozvana'],
  ['cancelled', 'cancelled', 'Pretplata je otkazana'],
  // An unknown reason is a full lock (subscription_expired without a reason too): the full-lock text.
  ['something_new', 'unknown', 'Pristup je zaključan'],
  [undefined as unknown as string, 'unknown', 'Pristup je zaključan'],
];

beforeEach(() => setLicenceLock(null));

describe('reason texts', () => {
  it.each(TABLE)('reason %s gives its own text', (raw, reason, title) => {
    expect(normalizeReason(raw)).toBe(reason);
    const m = licenceLockMessage(
      reason === 'expired' ? 'subscription_expired' : 'licence_blocked',
      normalizeReason(raw)
    );
    expect(m.title).toBe(title);
    expect(m.body).toMatch(/Obratite se podršci/);
  });
  it('subscription_expired without a reason gets the full-lock text, not the expiry text', () => {
    const err = {
      response: { status: 402, data: { code: 'subscription_expired', message: 'x' } },
    };
    const m = licenceLockMessage(licenceLockCode(err)!, licenceLockReason(err));
    expect(m.title).toBe('Pristup je zaključan');
    expect(m.body).not.toMatch(/ostaju vidljivi/);
  });
  it('never says istekla for anything but expired', () => {
    for (const r of ['suspended', 'revoked', 'cancelled', 'unknown'] as const) {
      expect(JSON.stringify(REASON_TEXTS[r])).not.toMatch(/istekla/);
    }
  });
  it('a full lock without a named cause locks viewing too, and never says reports stay visible', () => {
    for (const reason of ['expired', 'unknown'] as const) {
      const m = licenceLockMessage('licence_blocked', reason);
      expect(m.title).toBe('Pristup je zaključan');
      expect(m.body).toMatch(/pregled podataka/);
      expect(m.body).not.toMatch(/ostaju vidljivi/);
    }
  });
  it('a real expiry keeps the read-only text and a named block keeps its own', () => {
    expect(licenceLockMessage('subscription_expired', 'expired').title).toBe('Licenca je istekla');
    expect(licenceLockMessage('licence_blocked', 'suspended').title).toBe(
      'Licenca je suspendovana'
    );
  });
  it('an unknown 402 code with reason expired in the body is a full lock with the full-lock text', () => {
    const err = {
      response: { status: 402, data: { code: 'licence_something_new', reason: 'expired' } },
    };
    expect(licenceLockCode(err)).toBe('licence_blocked');
    expect(licenceLockMessage('licence_blocked', licenceLockReason(err)).body).toMatch(
      /pregled podataka/
    );
  });
  it('reads the reason from a 402 body and keeps it in the state', () => {
    const err = { response: { status: 402, data: { reason: 'revoked' } } };
    raiseLicenceLock('licence_blocked', licenceLockReason(err));
    expect(getLicenceReason()).toBe('revoked');
  });
});
