import { describe, expect, it } from 'vitest';
import { bannerFor, periodEndLabel, stateLabel } from '@/lib/licence';
import { deadlineFor } from '@/lib/licenceDeadline';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2030-06-15T10:00:00.000Z');
const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();
const st = (o: Record<string, unknown>) =>
  ({
    modules: [],
    limits: {},
    usage: {},
    graceUntil: null,
    reason: null,
    ...o,
  }) as unknown as LicenceStatus;

describe('trial licence', () => {
  it('banner names the trial from day one, not only in the last 14 days', () => {
    const b = bannerFor(st({ state: 'VALID', trial: true, currentPeriodEnd: at(30) }), NOW)!;
    expect(b.text).toMatch(/^Probna verzija, ističe za 30 dana/);
    expect(b.dismissible).toBe(false);
  });

  it('banner keeps the trial wording inside the warning window', () => {
    const b = bannerFor(st({ state: 'VALID', trial: true, currentPeriodEnd: at(5) }), NOW)!;
    expect(b.text).toMatch(/^Probna verzija, ističe za 5 dana/);
    expect(b.tone).toBe('warn');
  });

  it('the 24 hour warning stays the loud one', () => {
    const b = bannerFor(st({ state: 'VALID', trial: true, currentPeriodEnd: at(1) }), NOW)!;
    expect(b.tone).toBe('danger');
  });

  it('a paid licence far from its end shows no banner', () => {
    expect(bannerFor(st({ state: 'VALID', currentPeriodEnd: at(30) }), NOW)).toBeNull();
  });

  it('card heading, date label and countdown say trial', () => {
    const s = st({ state: 'VALID', trial: true, currentPeriodEnd: at(30) });
    expect(stateLabel('VALID', null, true)).toBe('Probna verzija');
    expect(periodEndLabel('VALID', true)).toBe('Probna verzija ističe: ');
    expect(deadlineFor(s, NOW)!.label).toBe('Probna verzija ističe: ');
    expect(deadlineFor(s, NOW)!.countdown).toBe('još 30 dana');
  });

  it('an expired trial is just expired', () => {
    expect(stateLabel('EXPIRED', 'expired', true)).toBe('Licenca je istekla');
  });
});
