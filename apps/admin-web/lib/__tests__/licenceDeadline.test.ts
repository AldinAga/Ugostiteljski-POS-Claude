import { describe, expect, it } from 'vitest';
import { deadlineFor } from '@/lib/licenceDeadline';
import { lockedAfterExpiryText } from '@/lib/licenceCapabilities';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2030-06-15T10:00:00.000Z');
const at = (days: number, hours = 0) =>
  new Date(NOW.getTime() + days * 86_400_000 + hours * 3_600_000).toISOString();
const st = (o: Record<string, unknown>) =>
  ({
    modules: [],
    limits: {},
    usage: {},
    graceUntil: null,
    reason: null,
    ...o,
  }) as unknown as LicenceStatus;

const AFTER = lockedAfterExpiryText();

describe('deadlineFor', () => {
  it.each([
    [30, 'još 30 dana', 'neutral', false],
    [21, 'još 21 dan', 'neutral', false],
    [15, 'još 15 dana', 'neutral', false],
    [14, 'još 14 dana', 'info', true],
    [8, 'još 8 dana', 'info', true],
    [7, 'još 7 dana', 'warn', true],
    [2, 'još 2 dana', 'warn', true],
    [1, 'još 1 dan', 'danger', true],
  ])('VALID with %i days left', (days, countdown, tone, after) => {
    const d = deadlineFor(st({ state: 'VALID', currentPeriodEnd: at(days) }), NOW)!;
    expect(d.label).toBe('Licenca važi do: ');
    expect(d.countdown).toBe(countdown);
    expect(d.tone).toBe(tone);
    expect(d.after).toBe(after ? AFTER : null);
  });

  it('VALID: the date is the Belgrade date of the period end', () => {
    expect(deadlineFor(st({ state: 'VALID', currentPeriodEnd: at(14) }), NOW)!.date).toBe(
      '29.06.2030.'
    );
  });

  it('VALID: 25 hours left rounds up to 2 dana (known rounding of daysLeft)', () => {
    const d = deadlineFor(st({ state: 'VALID', currentPeriodEnd: at(0, 25) }), NOW)!;
    expect(d.countdown).toBe('još 2 dana');
  });

  it('GRACE counts days to the end of the grace period and says what locks after it', () => {
    const d = deadlineFor(
      st({ state: 'GRACE', currentPeriodEnd: at(-2), graceUntil: at(5) }),
      NOW
    )!;
    expect(d.label).toBe('Prelazni rok traje do: ');
    expect(d.date).toBe('20.06.2030.');
    expect(d.countdown).toBe('još 5 dana');
    expect(d.tone).toBe('warn');
    expect(d.after).toBe(AFTER);
  });

  it('GRACE without a usable end has no block, a passed end has no count', () => {
    expect(deadlineFor(st({ state: 'GRACE', currentPeriodEnd: at(-2) }), NOW)).toBeNull();
    const d = deadlineFor(
      st({ state: 'GRACE', currentPeriodEnd: at(-9), graceUntil: at(-1) }),
      NOW
    )!;
    expect(d.countdown).toBeNull();
  });

  it.each([
    [-20, 'pre 20 dana'],
    [-21, 'pre 21 dan'],
    [-1, 'pre 1 dan'],
  ])('EXPIRED %i days ago', (days, countdown) => {
    const d = deadlineFor(
      st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: at(days) }),
      NOW
    )!;
    expect(d.label).toBe('Licenca je istekla: ');
    expect(d.countdown).toBe(countdown);
    expect(d.tone).toBe('danger');
    expect(d.after).toBeNull();
  });

  it('EXPIRED a few hours ago reads "danas"', () => {
    const d = deadlineFor(
      st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: at(0, -3) }),
      NOW
    )!;
    expect(d.countdown).toBe('danas');
  });

  it.each(['suspended', 'revoked', 'cancelled', 'unknown'])('blocked (%s) has no deadline', (r) => {
    expect(
      deadlineFor(st({ state: 'EXPIRED', reason: r, currentPeriodEnd: at(-3) }), NOW)
    ).toBeNull();
  });

  it('NONE and a missing date have no deadline', () => {
    expect(deadlineFor(st({ state: 'NONE', currentPeriodEnd: null }), NOW)).toBeNull();
    expect(deadlineFor(st({ state: 'VALID', currentPeriodEnd: null }), NOW)).toBeNull();
  });

  it('the lock sentence is built from the "Šta radi, a šta ne" list', () => {
    expect(AFTER).toBe(
      'Posle isteka je zaključano: nove porudžbine i dodavanje stavki; izmene jelovnika, cena i podešavanja.'
    );
  });
});
