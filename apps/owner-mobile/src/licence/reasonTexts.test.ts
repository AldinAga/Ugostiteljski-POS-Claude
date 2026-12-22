import { beforeEach, describe, expect, it } from 'vitest';
import { REASON_TEXTS, normalizeReason, type LicenceReason } from './reasonTexts';
import {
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
  ['something_new', 'unknown', 'Licenca nije aktivna, razlog se ne može potvrditi'],
  [undefined as unknown as string, 'unknown', 'Licenca nije aktivna, razlog se ne može potvrditi'],
];

beforeEach(() => setLicenceLock(null));

describe('reason texts', () => {
  it.each(TABLE)('reason %s gives its own text', (raw, reason, title) => {
    expect(normalizeReason(raw)).toBe(reason);
    const m = licenceLockMessage('licence_blocked', normalizeReason(raw));
    expect(m.title).toBe(title);
    expect(m.body).toMatch(/Obratite se podršci/);
  });
  it('never says istekla for anything but expired', () => {
    for (const r of ['suspended', 'revoked', 'cancelled', 'unknown'] as const) {
      expect(JSON.stringify(REASON_TEXTS[r])).not.toMatch(/istekla/);
    }
  });
  it('reads the reason from a 402 body and keeps it in the state', () => {
    const err = { response: { status: 402, data: { reason: 'revoked' } } };
    raiseLicenceLock('licence_blocked', licenceLockReason(err));
    expect(getLicenceReason()).toBe('revoked');
  });
});
