import { describe, expect, it } from 'vitest';
import { deadlineFor } from '@/lib/licenceDeadline';
import { lockedAfterGraceText } from '@/lib/licenceCapabilities';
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

const AFTER = lockedAfterGraceText();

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
    const d = deadlineFor(
      st({ state: 'VALID', currentPeriodEnd: at(days), graceUntil: at(days + 7) }),
      NOW
    )!;
    expect(d.label).toBe('Licenca važi do: ');
    expect(d.countdown).toBe(countdown);
    expect(d.tone).toBe(tone);
    if (!after) return expect(d.after).toBeNull();
    // Before anything locks there is a grace period, with its own end date.
    expect(d.after).toContain('Posle isteka sledi prelazni rok do ');
    expect(d.after).toContain('u kojem sve i dalje radi');
    expect(d.after).toContain(AFTER);
    expect(d.after!.indexOf('prelazni rok')).toBeLessThan(d.after!.indexOf(AFTER));
  });

  it('VALID: the date is the Belgrade date of the period end, not the UTC one', () => {
    // 22:30 UTC on 29 June is 00:30 on 30 June in Belgrade (summer time, UTC+2).
    const d = deadlineFor(
      st({ state: 'VALID', currentPeriodEnd: '2030-06-29T22:30:00.000Z' }),
      NOW
    )!;
    expect(d.date).toBe('30.06.2030.');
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

  it('EXPIRED a few hours ago on the same Belgrade day reads "danas"', () => {
    const d = deadlineFor(
      st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: at(0, -3) }),
      NOW
    )!;
    expect(d.countdown).toBe('danas');
    expect(d.date).toBe('15.06.2030.');
  });

  it('EXPIRED 23 hours ago, on yesterday\'s date, never reads "danas"', () => {
    const d = deadlineFor(
      st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: at(0, -23) }),
      NOW
    )!;
    expect(d.date).toBe('14.06.2030.');
    expect(d.countdown).toBe('pre 1 dan');
  });

  it('EXPIRED counts Belgrade calendar days, not UTC ones', () => {
    // Ended 22:30 UTC on 14 June = 00:30 on 15 June in Belgrade; "now" is 15 June 12:00 there.
    const d = deadlineFor(
      st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: '2030-06-14T22:30:00.000Z' }),
      NOW
    )!;
    expect(d.date).toBe('15.06.2030.');
    expect(d.countdown).toBe('danas');
  });

  it.each(['suspended', 'revoked', 'cancelled', 'unknown'])('blocked (%s) has no deadline', (r) => {
    expect(
      deadlineFor(st({ state: 'EXPIRED', reason: r, currentPeriodEnd: at(-3) }), NOW)
    ).toBeNull();
  });

  it('NONE has no deadline even when the server sent dates', () => {
    expect(
      deadlineFor(st({ state: 'NONE', currentPeriodEnd: at(10), graceUntil: at(17) }), NOW)
    ).toBeNull();
  });

  it('a missing date has no deadline', () => {
    expect(deadlineFor(st({ state: 'VALID', currentPeriodEnd: null }), NOW)).toBeNull();
  });

  it('the lock sentence is built from the "Šta radi, a šta ne" list and covers everything else', () => {
    // What works is open bills and payment, the kitchen, and menu/table/location reads with the QR
    // menu. The shift is locked: the gateway refuses to open or close it (owner decision).
    const [works, locked] = AFTER.split(' Sve ostalo je zaključano, među ostalim: ');
    expect(works).toBe(
      'Kad prelazni rok istekne, radi samo: pregled i naplata već otvorenih računa na kasi (gotovina samo ako je smena već otvorena); ' +
        'prikaz i označavanje stavki u kuhinji; ' +
        'pregled jelovnika, stolova i lokacija, uključujući QR meni za goste.'
    );
    expect(locked).toBe(
      'otvaranje i zatvaranje smene na kasi; nove porudžbine i dodavanje stavki; izmene jelovnika, cena i podešavanja; izveštaji, analitika, magacin i osoblje.'
    );
  });

  it('EXPIRED with an end in the future (contradictory data) shows the date but no "danas"', () => {
    const d = deadlineFor(
      st({ state: 'EXPIRED', reason: 'expired', currentPeriodEnd: at(3) }),
      NOW
    )!;
    expect(d.date).toBe('18.06.2030.');
    expect(d.countdown).toBeNull();
  });
});
