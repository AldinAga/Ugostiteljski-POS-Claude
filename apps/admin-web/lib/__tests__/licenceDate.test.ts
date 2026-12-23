import { describe, expect, it } from 'vitest';
import { bannerFor, daysLeft, formatDate } from '../licence';
import type { LicenceStatus } from '@/types/licence';

// Dates follow Belgrade time (CET UTC+1 in winter, CEST UTC+2 in summer), not UTC.
describe('formatDate in Europe/Belgrade', () => {
  it.each([
    ['2030-06-29T23:30:00Z', '30.06.2030.'], // CEST: 01:30 next day
    ['2030-06-29T21:59:59Z', '29.06.2030.'], // 23:59:59 CEST, still the 29th
    ['2030-06-29T22:00:00Z', '30.06.2030.'], // 00:00 CEST
    ['2030-12-31T22:30:00Z', '31.12.2030.'], // CET: 23:30 local
    ['2030-12-31T23:30:00Z', '01.01.2031.'], // CET: 00:30 next year
    ['2030-03-30T22:30:00Z', '30.03.2030.'], // CET, the day before the switch
    ['2030-03-30T23:30:00Z', '31.03.2030.'], // 00:30 on the switch day
    ['2030-10-26T22:30:00Z', '27.10.2030.'], // CEST: 00:30 next day
    ['2030-10-26T21:30:00Z', '26.10.2030.'],
  ])('%s -> %s', (iso, expected) => {
    expect(formatDate(iso)).toBe(expected);
  });

  it('null, empty and garbage give null', () => {
    expect(formatDate(null)).toBeNull();
    expect(formatDate('')).toBeNull();
    expect(formatDate('not a date')).toBeNull();
  });
});

describe('every date in the warnings uses it', () => {
  const NOW = new Date('2030-06-15T10:00:00Z');
  const base = {
    modules: [],
    limits: {},
    usage: { locations: 0, devices: 0, users: 0 },
  };
  const valid = (end: string): LicenceStatus => ({
    ...base,
    state: 'VALID',
    currentPeriodEnd: end,
    graceUntil: null,
  });

  it('14 and 7 day strips', () => {
    // 2030-06-29T23:30Z is 14 days 13.5 h ahead, so the count is 15; the date is the Belgrade 30th.
    expect(bannerFor(valid('2030-06-29T23:30:00Z'), NOW)).toBeNull();
    expect(bannerFor(valid('2030-06-28T23:30:00Z'), NOW)!.text).toBe(
      'Licenca ističe za 14 dana, 29.06.2030. Obnovite je na vreme.'
    );
    expect(bannerFor(valid('2030-06-22T23:30:00Z'), NOW)!.text).toContain('23.06.2030.');
  });

  it('1 day strip', () => {
    expect(bannerFor(valid('2030-06-15T23:30:00Z'), NOW)!.text).toBe(
      'Licenca ističe u roku od 24 sata, 16.06.2030. Obnovite je danas.'
    );
  });

  it('grace strip', () => {
    const grace: LicenceStatus = {
      ...base,
      state: 'GRACE',
      currentPeriodEnd: '2030-06-10T00:00:00Z',
      graceUntil: '2030-06-20T23:30:00Z',
    };
    expect(bannerFor(grace, NOW)!.text).toBe(
      'Licenca je istekla, radite u prelaznom roku do 21.06.2030.'
    );
  });
});

describe('day count does not jump at Belgrade midnight', () => {
  // Elapsed time, not calendar days: the same end gives the same count just before and just after
  // 00:00 in Belgrade (22:00 UTC in summer).
  const END = '2030-06-29T10:00:00Z';
  it('summer midnight', () => {
    expect(daysLeft(END, new Date('2030-06-15T21:59:59Z'))).toBe(
      daysLeft(END, new Date('2030-06-15T22:00:01Z'))
    );
  });
  it('winter midnight', () => {
    expect(daysLeft('2030-12-20T10:00:00Z', new Date('2030-12-05T22:59:59Z'))).toBe(
      daysLeft('2030-12-20T10:00:00Z', new Date('2030-12-05T23:00:01Z'))
    );
  });
  it('exactly 14 x 24 h is 14, one second more is 15', () => {
    const now = new Date('2030-06-15T22:30:00Z');
    expect(daysLeft('2030-06-29T22:30:00Z', now)).toBe(14);
    expect(daysLeft('2030-06-29T22:30:01Z', now)).toBe(15);
  });
});
