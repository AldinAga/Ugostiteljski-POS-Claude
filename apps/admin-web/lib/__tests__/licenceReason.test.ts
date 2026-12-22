import { describe, expect, it } from 'vitest';
import { bannerFor, licenceErrorMessage, stateExplanation, stateLabel } from '../licence';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2026-12-20T12:00:00Z');
const expired = (reason?: string): LicenceStatus => ({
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
  it.each(['suspended', 'revoked', 'cancelled', 'unknown', 'something_else'])(
    'EXPIRED + reason %s is a block everywhere, never "istekla"',
    (reason) => {
      expect(bannerFor(expired(reason), NOW)!.text).toBe(BLOCK);
      expect(stateLabel('EXPIRED', reason)).not.toMatch(/istekla/);
      expect(stateExplanation('EXPIRED', reason)).not.toMatch(/istekla/);
    }
  );

  it('EXPIRED + reason expired is a real expiry', () => {
    expect(bannerFor(expired('expired'), NOW)!.text).toBe(
      'Licenca je istekla. Izmene su zaključane.'
    );
    expect(stateLabel('EXPIRED', 'expired')).toBe('Licenca je istekla');
  });

  it('EXPIRED without a reason (older server) keeps the neutral text', () => {
    expect(bannerFor(expired(), NOW)!.text).toBe(
      'Licenca je istekla ili je suspendovana. Izmene su zaključane.'
    );
  });

  it('a licence_blocked 402 maps to the block text whatever the reason', () => {
    expect(licenceErrorMessage(402, 'licence_blocked')).toBe(BLOCK);
  });
});
