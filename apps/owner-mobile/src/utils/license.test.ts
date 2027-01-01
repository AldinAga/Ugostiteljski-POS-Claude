import { afterEach, describe, expect, it, vi } from 'vitest';
import { THEME_CONFIG } from '../constants';
import { contrastRatio } from './contrast';
import {
  buildLicenseView,
  daysLeft,
  formatDay,
  toneColorKey,
  warningLevel,
  type BannerTone,
  type LicenseStatus,
} from './license';

const NOW = new Date('2026-12-20T10:00:00Z');
const base: LicenseStatus = {
  state: 'VALID',
  currentPeriodEnd: '2027-06-01T00:00:00Z',
  graceUntil: null,
  modules: ['orders'],
  limits: { locations: 3 },
  usage: { locations: 2 },
};
// exactly `n` whole days after NOW
const endIn = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();
const view = (over: Partial<LicenseStatus>) => buildLicenseView({ ...base, ...over }, NOW);

describe('daysLeft', () => {
  it('rounds up and is 0 once passed', () => {
    expect(daysLeft(endIn(14), NOW)).toBe(14);
    expect(daysLeft(new Date(NOW.getTime() + 3 * 3_600_000).toISOString(), NOW)).toBe(1);
    expect(daysLeft(NOW.toISOString(), NOW)).toBe(0);
    expect(daysLeft(new Date(NOW.getTime() - 1000).toISOString(), NOW)).toBe(0);
  });
  it('is null for missing or garbage dates', () => {
    expect(daysLeft(null, NOW)).toBeNull();
    expect(daysLeft('nope', NOW)).toBeNull();
  });
});

describe('formatDay shows the date in Europe/Belgrade, not in UTC', () => {
  it.each([
    // winter, CET (UTC+1): 23:30 UTC on New Year's Eve is already 1 January in Belgrade
    ['2026-12-31T23:30:00Z', '01.01.2027.'],
    ['2026-12-31T22:59:00Z', '31.12.2026.'],
    // summer, CEST (UTC+2)
    ['2026-06-30T22:30:00Z', '01.07.2026.'],
    ['2026-06-30T21:59:00Z', '30.06.2026.'],
    // EU summer time starts 2026-03-29 01:00 UTC: the same 22:30 UTC is +1 the day before, +2 after
    ['2026-03-28T22:30:00Z', '28.03.2026.'],
    ['2026-03-29T22:30:00Z', '30.03.2026.'],
    // and ends 2026-10-25 01:00 UTC
    ['2026-10-24T21:30:00Z', '24.10.2026.'],
    ['2026-10-25T22:30:00Z', '25.10.2026.'],
  ])('%s is %s', (iso, expected) => {
    expect(formatDay(iso)).toBe(expected);
  });

  it('is null for a missing or garbage date', () => {
    expect(formatDay(null)).toBeNull();
    expect(formatDay(undefined)).toBeNull();
    expect(formatDay('nope')).toBeNull();
  });

  it('puts the Belgrade date on the licence screen', () => {
    const v = buildLicenseView({ ...base, currentPeriodEnd: '2026-12-31T23:30:00Z' }, NOW);
    expect(v.expiryText).toContain('01.01.2027.');
  });
});

describe('warningLevel edges', () => {
  it.each([
    [15, 'none'],
    [14, 'd14'],
    [8, 'd14'],
    [7, 'd7'],
    [2, 'd7'],
    [1, 'd1'],
    [0, 'expired'],
    [-1, 'expired'],
  ] as const)('%i days -> %s', (days, level) => {
    expect(warningLevel(days)).toBe(level);
  });
});

describe('last-day banner follows the Belgrade calendar day', () => {
  // [now, end, title]: hours left < 24 but the Belgrade date of the end decides "danas" or "sutra".
  it.each([
    ['2026-12-20T10:00:00Z', '2026-12-20T22:59:00Z', 'Licenca ističe danas'], // 23:59 CET, same day
    ['2026-12-20T10:00:00Z', '2026-12-20T23:30:00Z', 'Licenca ističe sutra'], // 00:30 CET on the 21st
    ['2027-07-01T10:00:00Z', '2027-07-01T21:59:00Z', 'Licenca ističe danas'], // 23:59 CEST, same day
    ['2027-07-01T10:00:00Z', '2027-07-01T22:30:00Z', 'Licenca ističe sutra'], // 00:30 CEST on the 2nd
    ['2027-03-27T22:30:00Z', '2027-03-28T00:00:00Z', 'Licenca ističe sutra'], // 23:30 CET, DST night
  ])('%s -> %s: %s', (now, end, title) => {
    const v = buildLicenseView({ ...base, currentPeriodEnd: end }, new Date(now));
    expect(v.banner?.title).toBe(title);
  });
});

describe('banner per threshold', () => {
  it('has a different tone and title at 14, 7 and 1 day', () => {
    const b = [14, 7, 1].map((d) => view({ currentPeriodEnd: endIn(d) }).banner);
    expect(b.map((x) => x?.tone)).toEqual(['notice', 'urgent', 'critical']);
    expect(b[0]?.title).toBe('Licenca ističe za 14 dana');
    expect(b[1]?.title).toBe(`Licenca ističe ${formatDay(endIn(7))}`);
    expect(b[2]?.title).toBe('Licenca ističe sutra');
    expect(view({ currentPeriodEnd: endIn(15) }).banner).toBeNull();
  });
});

describe('expired licence', () => {
  it('VALID with a past date stays what the server said (the phone clock is not the source of truth)', () => {
    const v = view({ currentPeriodEnd: endIn(-1) });
    expect(v.active).toBe(true);
    expect(v.statusLabel).toBe('Licenca je aktivna');
    expect(v.banner).toBeNull();
    expect(v.modules).toEqual(['orders']);
  });

  it('server EXPIRED wins over a future date', () => {
    const v = view({ state: 'EXPIRED' });
    expect(v.active).toBe(false);
    expect(v.banner?.tone).toBe('expired');
    expect(v.modules).toEqual([]);
  });

  it('GRACE says so and shows the grace date, not "active"', () => {
    const v = view({ state: 'GRACE', graceUntil: '2027-01-07T12:00:00Z' });
    expect(v.active).toBe(false);
    expect(v.statusLabel).toBe('Prelazni rok');
    expect(v.banner?.message).toContain('do 07.01.2027.');
  });

  it('NONE is stated as no licence', () => {
    const v = view({ state: 'NONE', currentPeriodEnd: null, modules: [], limits: {} });
    expect(v.statusLabel).toBe('Licenca nije aktivna');
    expect(v.active).toBe(false);
  });
});

describe('unknown or malformed server state', () => {
  const unknown = (over: object) => buildLicenseView(over as LicenseStatus, NOW);
  it.each([{ state: 'SUSPENDED' }, {}, { state: '' }, { state: 'valid' }, { state: null }])(
    'never reads as active: %j',
    (body) => {
      const v = unknown({ ...body, currentPeriodEnd: endIn(30), modules: ['orders'] });
      expect(v.known).toBe(false);
      expect(v.active).toBe(false);
      expect(v.statusLabel).toBe('Stanje licence trenutno nije poznato');
      expect(v.banner).toBeNull();
      expect(v.modules).toEqual([]);
    }
  );
  it('a body without modules or limits does not throw', () => {
    const v = unknown({ state: 'VALID' });
    expect(v.modules).toEqual([]);
    expect(v.limits).toEqual([]);
    expect(v.active).toBe(false);
  });
});

describe('modules and limits', () => {
  it('shows an unknown module key raw, next to a known one, without dropping it', () => {
    expect(view({ modules: ['orders', 'xyz_future'] }).modules).toEqual(['orders', 'xyz_future']);
  });

  it('known limit keys get Serbian names, unknown keys stay raw, null is unlimited', () => {
    const v = view({
      limits: { locations: 3, devices: null, seats_x: 9 },
      usage: { locations: 2 },
    });
    expect(v.limits).toEqual([
      { key: 'locations', label: 'Lokacije', text: '2 od 3' },
      { key: 'devices', label: 'Uređaji', text: 'bez ograničenja' },
      { key: 'seats_x', label: 'seats_x', text: 'najviše 9' },
    ]);
  });

  it('unknown expiry is stated, not invented', () => {
    const v = view({ currentPeriodEnd: null });
    expect(v.expiryText).toBe('Datum isteka nije poznat');
    expect(v.banner).toBeNull();
  });
});

describe('contrast in both themes', () => {
  const tones: BannerTone[] = ['notice', 'urgent', 'critical', 'expired'];
  for (const mode of ['light', 'dark'] as const) {
    it(`${mode}: banner colours and text are AA on surface and background`, () => {
      const c = THEME_CONFIG[mode].colors;
      for (const bg of [c.surface, c.background]) {
        for (const tone of tones) {
          expect(contrastRatio(c[toneColorKey(tone)], bg)).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrastRatio(c.text, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(c.textSecondary, bg)).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

describe('unknown and lapsed states say nothing untrue', () => {
  it('an unknown state shows no expiry line, no limits section', () => {
    const v = view({
      state: 'SUSPENDED' as never,
      currentPeriodEnd: endIn(30),
      limits: { locations: 3 },
    });
    expect(v.statusLabel).toBe('Stanje licence trenutno nije poznato');
    expect(v.expiryText).toBe('');
    expect(v.limits).toEqual([]);
    expect(v.showLimits).toBe(false);
  });

  it('EXPIRED with a future date never says "Važi do"', () => {
    const v = view({ state: 'EXPIRED', currentPeriodEnd: endIn(30) });
    expect(v.expiryText).toBe('');
    expect(v.showLimits).toBe(false);
  });

  it('GRACE with a past date says "Istekla", EXPIRED stays neutral, NONE says nothing', () => {
    expect(view({ state: 'EXPIRED', currentPeriodEnd: endIn(-3) }).expiryText).toMatch(
      /^Plaćeni period je završen /
    );
    expect(view({ state: 'GRACE', currentPeriodEnd: endIn(-3) }).expiryText).toMatch(/^Istekla /);
    expect(view({ state: 'NONE', currentPeriodEnd: null }).expiryText).toBe('');
  });

  it('a VALID licence still shows its date and limits', () => {
    const v = view({ state: 'VALID', currentPeriodEnd: endIn(30), limits: { locations: 3 } });
    expect(v.expiryText).toMatch(/^Važi do /);
    expect(v.showLimits).toBe(true);
  });
});

describe('followups from the PR 205 review', () => {
  it('an unknown state with a past date never says "Istekla"', () => {
    const v = view({ state: 'SUSPENDED' as never, currentPeriodEnd: endIn(-3) });
    expect(v.expiryText).toBe('');
  });

  it('VALID with a past date does not print a past "Važi do"', () => {
    const v = view({ state: 'VALID', currentPeriodEnd: endIn(-3) });
    expect(v.expiryText).toBe('Licenca je aktivna, datum isteka nije potvrđen');
    expect(v.expiryText).not.toMatch(/\d{2}\.\d{2}\.\d{4}/);
    expect(v.active).toBe(true);
  });

  it.each(['orders', 42, { a: 1 }, null])('modules %j (not an array) does not throw', (modules) => {
    const v = view({ modules: modules as never });
    expect(v.modules).toEqual([]);
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(true);
  });
});

describe('review followups: what cannot be confirmed is not green', () => {
  const past = { currentPeriodEnd: '2026-03-01T00:00:00Z' };
  const fresh = NOW.getTime() - 3_600_000;
  const ctx = (over: object) => buildLicenseView({ ...base, ...past }, NOW, over);

  it('offline VALID with a past date says it cannot be confirmed', () => {
    const v = ctx({ offline: true, fetchedAt: fresh });
    expect(v.active).toBe(false);
    expect(v.statusLabel).toBe('Stanje se ne može potvrditi');
    expect(v.expiryText).toBe('');
    expect(v.banner).toBeNull();
  });

  it('online VALID with a past date is active but says the date is not confirmed', () => {
    const v = ctx({ offline: false, fetchedAt: fresh });
    expect(v.active).toBe(true);
    expect(v.expiryText).toBe('Licenca je aktivna, datum isteka nije potvrđen');
    expect(v.expiryText).not.toContain('Server');
  });

  it('a phone clock before the fetch time is not trusted', () => {
    const v = buildLicenseView(base, NOW, { fetchedAt: NOW.getTime() + 86_400_000 });
    expect(v.active).toBe(false);
    expect(v.expiryText).toBe('');
    expect(v.statusLabel).toBe('Stanje se ne može potvrditi');
  });

  it.each([
    ['offline', { offline: true, fetchedAt: NOW.getTime() - 3_600_000 }],
    ['5xx cache, 3 days old', { offline: true, fetchedAt: NOW.getTime() - 3 * 86_400_000 }],
    ['older than 7 days', { offline: false, fetchedAt: NOW.getTime() - 8 * 86_400_000 }],
  ])('cached VALID expiring tomorrow keeps warning and date, not green (%s)', (_n, c) => {
    const v = buildLicenseView({ ...base, currentPeriodEnd: endIn(1) }, NOW, c);
    expect(v.banner?.title).toBe('Licenca ističe sutra');
    expect(v.banner?.message).toContain('nije potvrđen');
    expect(v.expiryText).toBe('Važi do 21.12.2026. (nepotvrđeno)');
    expect(v.unconfirmed).toBe(true);
    expect(v.active).toBe(false);
  });

  it('cached VALID with a untrusted phone clock shows no warning or date', () => {
    const v = buildLicenseView({ ...base, currentPeriodEnd: endIn(1) }, NOW, {
      offline: true,
      fetchedAt: NOW.getTime() + 86_400_000,
    });
    expect(v.banner).toBeNull();
    expect(v.expiryText).toBe('');
  });

  it('offline VALID within 7 days is not green: last check age, not confirmed', () => {
    const at = (ms: number) =>
      buildLicenseView(base, NOW, { offline: true, fetchedAt: NOW.getTime() - ms });
    const v = at(3 * 86_400_000);
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(true);
    expect(v.statusLabel).toBe('Licenca je aktivna (poslednja provera pre 3 dana, nije potvrđeno)');
    expect(at(1000).statusLabel).toBe(
      'Licenca je aktivna (poslednja provera danas, nije potvrđeno)'
    );
    expect(at(7 * 86_400_000).statusLabel).toContain('pre 7 dana');
    expect(at(7 * 86_400_000 + 1).statusLabel).toBe('Stanje se ne može potvrditi');
  });

  it('offline VALID that expired 2 hours ago (days === 0) cannot be confirmed', () => {
    const end = new Date(NOW.getTime() - 2 * 3_600_000).toISOString();
    const v = buildLicenseView({ ...base, currentPeriodEnd: end }, NOW, {
      offline: true,
      fetchedAt: fresh,
    });
    expect(v.statusLabel).toBe('Stanje se ne može potvrditi');
  });

  it('clock skew under 60 s is tolerated, beyond it is not trusted', () => {
    const at = (skew: number) =>
      buildLicenseView(base, NOW, { fetchedAt: NOW.getTime() + skew }).unconfirmed;
    expect(at(30_000)).toBe(false);
    expect(at(61_000)).toBe(true);
  });

  it('GRACE the server just returned, grace end already past by the phone clock, is unconfirmed not expired', () => {
    const v = buildLicenseView(
      { ...base, state: 'GRACE', graceUntil: '2026-12-19T00:00:00Z' },
      NOW,
      { offline: false, fetchedAt: NOW.getTime() - 60_000 }
    );
    expect(v.unconfirmed).toBe(true);
    expect(v.banner).toBeNull();
    expect(v.statusLabel).toBe('Stanje se ne može potvrditi');
  });

  it('GRACE seen by the server that ended 2 hours ago (days === 0) is a real expiry', () => {
    const v = buildLicenseView(
      {
        ...base,
        state: 'GRACE',
        graceUntil: new Date(NOW.getTime() - 2 * 3_600_000).toISOString(),
      },
      NOW,
      { offline: true, fetchedAt: NOW.getTime() - 3 * 3_600_000 }
    );
    expect(v.statusLabel).toBe('Licenca je istekla');
  });

  it('cached GRACE whose grace window is over is a real expiry', () => {
    const v = buildLicenseView(
      { ...base, state: 'GRACE', ...past, graceUntil: '2026-03-08T00:00:00Z' },
      NOW,
      { offline: true, fetchedAt: Date.parse('2026-03-05T00:00:00Z') }
    );
    expect(v.banner?.title).toBe('Licenca je istekla');
    expect(v.banner?.message).not.toContain('prelaznom roku');
    expect(v.statusLabel).toBe('Licenca je istekla');
    expect(v.active).toBe(false);
  });

  it('EXPIRED does not claim "istekla" (the server also sends it for suspended)', () => {
    const v = view({ state: 'EXPIRED' });
    expect(v.statusLabel).toBe('Licenca nije aktivna');
    expect(v.banner?.title).toBe('Licenca nije aktivna');
  });

  it('expired 2 hours ago (days === 0) is not a "Važi do" and not a banner', () => {
    const end = new Date(NOW.getTime() - 2 * 3_600_000).toISOString();
    const v = view({ currentPeriodEnd: end });
    expect(v.expiryText).toBe('Licenca je aktivna, datum isteka nije potvrđen');
    expect(daysLeft(end, NOW)).toBe(0);
    expect(v.banner).toBeNull();
  });

  it('modules with non-string items do not reach <Text>', () => {
    expect(view({ modules: [{}, 'orders', 3] as never }).modules).toEqual(['orders']);
  });
});

describe('d7 warning names the Belgrade expiry date', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const at = (nowIso: string, endIso: string, over: Partial<LicenseStatus> = {}, ctx = {}) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(nowIso));
    return buildLicenseView({ ...base, currentPeriodEnd: endIso, ...over }, new Date(), ctx).banner;
  };

  it('exactly 7 days: date in the title, urgent tone', () => {
    const b = at('2026-12-20T10:00:00Z', '2026-12-27T10:00:00Z');
    expect(b?.title).toBe('Licenca ističe 27.12.2026.');
    expect(b?.tone).toBe('urgent');
  });

  it('8 days: no date, the softer notice stays', () => {
    const b = at('2026-12-20T10:00:00Z', '2026-12-28T10:00:00Z');
    expect(b?.title).toBe('Licenca ističe za 8 dana');
    expect(b?.tone).toBe('notice');
  });

  it('2 days: date; 1 day: sutra; last day: danas', () => {
    expect(at('2026-12-20T10:00:00Z', '2026-12-22T10:00:00Z')?.title).toBe(
      'Licenca ističe 22.12.2026.'
    );
    expect(at('2026-12-20T10:00:00Z', '2026-12-21T10:00:00Z')?.title).toBe('Licenca ističe sutra');
    expect(at('2026-12-20T10:00:00Z', '2026-12-20T20:00:00Z')?.title).toBe('Licenca ističe danas');
  });

  it('winter midnight in Belgrade: 23:30Z is already the next day, 7 days out is still a date', () => {
    // now 00:30 CET on the 20th; end 7 calendar days later at 00:10 CET (23:10Z on the 26th)
    expect(at('2026-12-19T23:30:00Z', '2026-12-26T23:10:00Z')?.title).toBe(
      'Licenca ističe 27.12.2026.'
    );
    // end 8 calendar days later at 00:10 CET: past the threshold
    expect(at('2026-12-19T23:30:00Z', '2026-12-27T23:10:00Z')?.title).toBe(
      'Licenca ističe za 8 dana'
    );
  });

  it('summer midnight in Belgrade: 22:30Z is already the next day', () => {
    // now 00:30 CEST on 1 July; end 7 calendar days later at 00:10 CEST (22:10Z on 7 July)
    expect(at('2027-06-30T22:30:00Z', '2027-07-07T22:10:00Z')?.title).toBe(
      'Licenca ističe 08.07.2027.'
    );
    expect(at('2027-06-30T22:30:00Z', '2027-07-08T22:10:00Z')?.title).toBe(
      'Licenca ističe za 8 dana'
    );
  });

  it('end 23:00 Belgrade tomorrow is "sutra" even though it is under 36 hours away', () => {
    // now 11:00 CET on the 20th; end 23:00 CET on the 21st (22:00Z)
    expect(at('2026-12-20T10:00:00Z', '2026-12-21T22:00:00Z')?.title).toBe('Licenca ističe sutra');
  });

  it('early morning now with an evening end 7 calendar days later still shows the date', () => {
    // now 06:00 CET on the 20th; end 21:00 CET on the 27th (20:00Z)
    expect(at('2026-12-20T05:00:00Z', '2026-12-27T20:00:00Z')?.title).toBe(
      'Licenca ističe 27.12.2026.'
    );
  });

  it('cached or clock-doubtful: the date warning stays marked as unconfirmed, never green', () => {
    const now = '2026-12-20T10:00:00Z';
    const end = '2026-12-25T10:00:00Z';
    const b = at(now, end, {}, { offline: true, fetchedAt: Date.parse(now) - 3_600_000 });
    expect(b?.title).toBe('Licenca ističe 25.12.2026.');
    expect(b?.message).toContain('nije potvrđen');
    const v = buildLicenseView({ ...base, currentPeriodEnd: end }, new Date(now), {
      offline: true,
      fetchedAt: Date.parse(now) - 3_600_000,
    });
    expect(v.unconfirmed).toBe(true);
    expect(v.active).toBe(false);
    expect(v.expiryText).toBe('Važi do 25.12.2026. (nepotvrđeno)');
  });

  it('GRACE is left alone', () => {
    const b = at('2026-12-20T10:00:00Z', '2026-12-22T10:00:00Z', {
      state: 'GRACE',
      graceUntil: '2026-12-25T10:00:00Z',
    });
    expect(b?.title).toBe('Prelazni rok');
  });
});
