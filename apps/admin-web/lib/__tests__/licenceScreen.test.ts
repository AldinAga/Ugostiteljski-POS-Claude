import { describe, expect, it } from 'vitest';
import { formatCheckedAt, renewalMessage } from '../licenceScreen';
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

describe('formatCheckedAt', () => {
  it('formats local time as dd.mm.gggg. HH:mm', () => {
    expect(formatCheckedAt(new Date(2026, 11, 2, 7, 5).getTime())).toBe('02.12.2026. 07:05');
  });
  it('0 / missing means never checked, not 1970', () => {
    expect(formatCheckedAt(0)).toBeNull();
    expect(formatCheckedAt(undefined)).toBeNull();
  });
});

describe('renewalMessage', () => {
  it('valid with plenty of time: nothing to say', () => {
    expect(renewalMessage(base, NOW)).toBeNull();
  });
  it('valid but ending within 14 days', () => {
    expect(renewalMessage(st({ currentPeriodEnd: '2026-12-30T00:00:00Z' }), NOW)).toMatch(
      /uskoro ističe/
    );
  });
  it('unknown end date is not an expiry', () => {
    expect(renewalMessage(st({ currentPeriodEnd: null }), NOW)).toBeNull();
  });
  it('grace', () => {
    expect(renewalMessage(st({ state: 'GRACE' }), NOW)).toMatch(/prelaznom roku/);
  });
  it('expired vs blocked are different messages', () => {
    expect(renewalMessage(st({ state: 'EXPIRED', reason: 'expired' }), NOW)).toMatch(/istekla/);
    expect(renewalMessage(st({ state: 'EXPIRED', reason: 'suspended' }), NOW)).toMatch(/blokirana/);
    expect(renewalMessage(st({ state: 'EXPIRED' }), NOW)).toMatch(/blokirana/);
  });
  it('none', () => {
    expect(renewalMessage(st({ state: 'NONE' }), NOW)).toMatch(/nije aktivirana/);
  });
});
