import { describe, expect, it } from 'vitest';
import { formatRefreshedAt, renewalMessage } from '../licenceScreen';
import { bannerFor, BLOCKED_LABEL, stateExplanation, stateLabel } from '../licence';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2026-12-22T10:00:00Z');
const base: LicenceStatus = {
  state: 'VALID',
  currentPeriodEnd: '2027-06-01T00:00:00Z',
  graceUntil: null,
  modules: [],
  limits: {},
  usage: { locations: 0, devices: 0, users: 0 },
};
const st = (o: object) => ({ ...base, ...o }) as LicenceStatus;
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

describe('formatRefreshedAt', () => {
  it('formats local time as dd.mm.gggg. HH:mm', () => {
    expect(formatRefreshedAt(new Date(2026, 11, 2, 7, 5).getTime())).toBe('02.12.2026. 07:05');
  });
  it('0 / missing means never loaded, not 1970', () => {
    expect(formatRefreshedAt(0)).toBeNull();
    expect(formatRefreshedAt(undefined)).toBeNull();
  });
});

describe('renewalMessage', () => {
  it('valid with plenty of time: nothing to say', () => {
    expect(renewalMessage(base, NOW)).toBeNull();
  });
  it('boundary: 14 days left warns, 15 does not', () => {
    expect(renewalMessage(st({ currentPeriodEnd: inDays(14) }), NOW)).toMatch(/uskoro ističe/);
    expect(renewalMessage(st({ currentPeriodEnd: inDays(15) }), NOW)).toBeNull();
  });
  it('unknown end date is not an expiry', () => {
    expect(renewalMessage(st({ currentPeriodEnd: null }), NOW)).toBeNull();
  });
  it('grace', () => {
    expect(renewalMessage(st({ state: 'GRACE' }), NOW)).toMatch(/prelaznom roku/);
  });
  it('expired gets a renewal message; a block does not repeat the block text', () => {
    expect(renewalMessage(st({ state: 'EXPIRED', reason: 'expired' }), NOW)).toMatch(
      /Za obnovu se obratite podršci/
    );
    expect(renewalMessage(st({ state: 'EXPIRED', reason: 'suspended' }), NOW)).toBeNull();
    expect(renewalMessage(st({ state: 'EXPIRED' }), NOW)).toBeNull();
  });
  it('none', () => {
    expect(renewalMessage(st({ state: 'NONE' }), NOW)).toMatch(/nije aktivirana/);
  });
});

describe('block wording is one source', () => {
  it.each(['suspended', 'revoked', 'cancelled', 'unknown', undefined])(
    'EXPIRED + %s: label, explanation and banner say blokirana, never istekla',
    (reason) => {
      const texts = [
        stateLabel('EXPIRED', reason),
        stateExplanation('EXPIRED', reason),
        bannerFor(st({ state: 'EXPIRED', reason }), NOW)?.text ?? '',
      ];
      for (const t of texts) {
        expect(t).toContain(BLOCKED_LABEL);
        expect(t).not.toMatch(/istekla/);
      }
    }
  );
  it('EXPIRED + expired says istekla in label and banner, never blokirana', () => {
    const texts = [
      stateLabel('EXPIRED', 'expired'),
      bannerFor(st({ state: 'EXPIRED', reason: 'expired' }), NOW)?.text ?? '',
    ];
    for (const t of texts) {
      expect(t).toMatch(/istekla/);
      expect(t).not.toMatch(/blokirana/);
    }
  });
});
