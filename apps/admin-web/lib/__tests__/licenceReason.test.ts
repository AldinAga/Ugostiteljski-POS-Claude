import { describe, expect, it } from 'vitest';
import { bannerFor, licenceErrorMessage, stateExplanation, stateLabel } from '../licence';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2026-12-20T12:00:00Z');
const expired = (reason?: string | null): LicenceStatus => ({
  state: 'EXPIRED',
  reason,
  currentPeriodEnd: null,
  graceUntil: null,
  modules: [],
  limits: {},
  usage: { locations: 0, devices: 0, users: 0 },
});
const BLOCK = 'Licenca je blokirana. Obratite se podršci.';

describe('reason-specific licence text', () => {
  it.each(['suspended', 'revoked', 'cancelled', 'unknown', 'something_else', null, undefined])(
    'EXPIRED + reason %s is a block everywhere, never "istekla"',
    (reason) => {
      expect(bannerFor(expired(reason), NOW)!.text).toBe(BLOCK);
      expect(stateLabel('EXPIRED', reason)).not.toMatch(/istekla/);
      expect(stateExplanation('EXPIRED', reason)).not.toMatch(/istekla/);
    }
  );

  it('EXPIRED + reason expired is a real expiry and says reading works', () => {
    expect(bannerFor(expired('expired'), NOW)!.text).toBe(
      'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.'
    );
    expect(stateLabel('EXPIRED', 'expired')).toBe('Licenca je istekla');
  });

  it('licence_blocked and unknown 402 codes map to the block text', () => {
    expect(licenceErrorMessage(402, 'licence_blocked')).toBe(BLOCK);
    expect(licenceErrorMessage(402, 'brand_new')).toBe(BLOCK);
    expect(licenceErrorMessage(402, undefined)).toBe(BLOCK);
  });

  it('only a 402 is touched', () => {
    expect(licenceErrorMessage(500, 'licence_blocked')).toBeUndefined();
  });
});
