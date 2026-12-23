import { describe, expect, it } from 'vitest';
import {
  bannerFor,
  daysLeft,
  formatDate,
  limitRowLabel,
  limitRows,
  NO_LICENCE_TEXT,
  stateExplanation,
  stateLabel,
  usageLabel,
  usageRatio,
  warningLevel,
} from '../licence';
import type { LicenceStatus } from '@/types/licence';

const NOW = new Date('2026-12-20T12:00:00Z');
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

const status = (over: Partial<LicenceStatus>): LicenceStatus => ({
  state: 'VALID',
  currentPeriodEnd: inDays(60),
  graceUntil: null,
  modules: [],
  limits: {},
  usage: { locations: 1, devices: 2, users: 3 },
  ...over,
});

describe('daysLeft', () => {
  it('counts whole days, rounding a partial day up', () => {
    expect(daysLeft(inDays(14), NOW)).toBe(14);
    expect(daysLeft(new Date(NOW.getTime() + 3_600_000).toISOString(), NOW)).toBe(1);
    expect(Number.isInteger(daysLeft(inDays(5.4), NOW))).toBe(true);
  });
  it('is 0 at the instant and negative afterwards, never -0', () => {
    expect(Object.is(daysLeft(NOW.toISOString(), NOW), 0)).toBe(true);
    expect(daysLeft(inDays(-3), NOW)).toBe(-3);
  });
  it('is null for missing or unparsable input', () => {
    expect(daysLeft(null, NOW)).toBeNull();
    expect(daysLeft('nije datum', NOW)).toBeNull();
  });
});

describe('warningLevel thresholds', () => {
  it.each([
    [null, 'none'],
    [15, 'none'],
    [14, 'd14'],
    [8, 'd14'],
    [7, 'd7'],
    [2, 'd7'],
    [1, 'd1'],
    [0, 'expired'],
    [-4, 'expired'],
  ] as const)('%s days -> %s', (d, level) => expect(warningLevel(d)).toBe(level));
});

describe('usage', () => {
  it('formats used of limit', () => expect(usageLabel(3, 5)).toBe('3 od 5'));
  it('null limit is unlimited', () => expect(usageLabel(3, null)).toBe('bez ograničenja'));
  it('unknown is a dash, never 0', () => {
    expect(usageLabel(3, undefined)).toBe('—');
    expect(usageLabel(undefined, 5)).toBe('—');
    expect(usageLabel(null, 5)).toBe('—');
  });
  it('keeps a real 0 usage', () => expect(usageLabel(0, 5)).toBe('0 od 5'));
  it('ratio may exceed 1 and is null when unknown or unlimited', () => {
    expect(usageRatio(6, 5)).toBeCloseTo(1.2);
    expect(usageRatio(3, null)).toBeNull();
    expect(usageRatio(3, undefined)).toBeNull();
    expect(usageRatio(undefined, 5)).toBeNull();
    expect(usageRatio(1, 0)).toBeNull();
  });
  it('limitRows lists every limits key, maps known names and keeps unknown raw', () => {
    const s = status({ limits: { users: null, sms: 100, custom_x: 2, devices: 4 } });
    expect(limitRows(s).map((r) => [r.key, r.label, r.limit, r.used])).toEqual([
      ['users', 'Korisnici', null, 3],
      ['sms', 'SMS poruke', 100, undefined],
      ['custom_x', 'custom_x', 2, undefined],
      ['devices', 'Uređaji', 4, 2],
    ]);
    expect(limitRows(status({ limits: {} }))).toEqual([]);
  });
  it('limitRowLabel: usage text, or limit only when usage is absent', () => {
    const [users, sms, custom, devices] = limitRows(
      status({ limits: { users: null, sms: 100, installations: null, devices: 4 } })
    );
    expect(limitRowLabel(users)).toBe('bez ograničenja');
    expect(limitRowLabel(sms)).toBe('Limit: 100');
    expect(limitRowLabel(custom)).toBe('bez ograničenja');
    expect(limitRowLabel(devices)).toBe('2 od 4');
  });
});

describe('formatDate', () => {
  it('is dd.mm.yyyy. in Belgrade time', () =>
    expect(formatDate('2026-01-05T23:59:00Z')).toBe('06.01.2026.'));
  it('is null for empty or invalid', () => {
    expect(formatDate(null)).toBeNull();
    expect(formatDate('x')).toBeNull();
  });
});

describe('state copy', () => {
  it('has Serbian text for every state', () => {
    for (const s of ['VALID', 'GRACE', 'EXPIRED', 'NONE'] as const) {
      expect(stateLabel(s).length).toBeGreaterThan(3);
      expect(stateExplanation(s).length).toBeGreaterThan(10);
    }
    expect(stateLabel('GRACE')).toBe('Prelazni rok');
  });
});

describe('bannerFor', () => {
  it('is null without data', () => expect(bannerFor(undefined, NOW)).toBeNull());
  it('GRACE is a warning with the grace date', () => {
    const b = bannerFor(status({ state: 'GRACE', graceUntil: '2027-01-03T10:00:00Z' }), NOW);
    expect(b).toMatchObject({ tone: 'warn', role: 'status' });
    expect(b!.text).toBe('Licenca je istekla, radite u prelaznom roku do 03.01.2027.');
  });
  it('EXPIRED is a danger alert', () => {
    expect(bannerFor(status({ state: 'EXPIRED', reason: 'expired' }), NOW)).toMatchObject({
      tone: 'danger',
      role: 'alert',
      text: 'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.',
    });
  });
  it('VALID warns only within 14 days', () => {
    expect(bannerFor(status({ currentPeriodEnd: inDays(15) }), NOW)).toBeNull();
    expect(bannerFor(status({ currentPeriodEnd: inDays(14) }), NOW)!.text).toBe(
      'Licenca ističe za 14 dana, 03.01.2027. Obnovite je na vreme.'
    );
    expect(bannerFor(status({ currentPeriodEnd: inDays(1) }), NOW)!.text).toBe(
      'Licenca ističe u roku od 24 sata, 21.12.2026. Obnovite je danas.'
    );
  });
  it('NONE is fully locked: alert with the no-licence text', () =>
    expect(bannerFor(status({ state: 'NONE' }), NOW)).toMatchObject({
      role: 'alert',
      text: NO_LICENCE_TEXT,
    }));
});
