import { describe, expect, it } from 'vitest';
import { buildLicenseView, daysUntilExpiry, warningLevel, type LicenseSummary } from './license';

const NOW = new Date('2026-12-20T10:30:00Z');
const base: LicenseSummary = {
  state: 'VALID',
  periodEnd: '2027-06-01T00:00:00Z',
  modules: [{ key: 'orders', name: 'Narudžbine' }],
  limits: [{ key: 'locations', label: 'Lokacije', limit: 3, used: 2 }],
};
const endIn = (days: number) => new Date(Date.UTC(2026, 11, 20 + days, 23, 59)).toISOString();

describe('daysUntilExpiry', () => {
  it('counts UTC calendar days, not 24h blocks', () => {
    expect(daysUntilExpiry('2026-12-20T23:59:59Z', NOW)).toBe(0);
    expect(daysUntilExpiry('2026-12-21T00:00:00Z', NOW)).toBe(1);
    expect(daysUntilExpiry('2026-12-19T23:59:59Z', NOW)).toBe(-1);
  });
  it('is null for missing or garbage dates', () => {
    expect(daysUntilExpiry(null, NOW)).toBeNull();
    expect(daysUntilExpiry('nope', NOW)).toBeNull();
  });
});

describe('warningLevel edges', () => {
  it.each([
    [15, 'none'],
    [14, 'notice'],
    [8, 'notice'],
    [7, 'urgent'],
    [2, 'urgent'],
    [1, 'critical'],
    [0, 'critical'],
    [-1, 'expired'],
  ] as const)('%i days -> %s', (days, level) => {
    expect(warningLevel(days)).toBe(level);
  });
});

describe('buildLicenseView', () => {
  it('uses a different tone/title at each threshold', () => {
    const titles = [14, 7, 1].map(
      (d) => buildLicenseView({ ...base, periodEnd: endIn(d) }, NOW).banner
    );
    expect(titles.map((b) => b?.level)).toEqual(['notice', 'urgent', 'critical']);
    expect(titles[0]?.title).toBe('Licenca ističe za 14 dana');
    expect(titles[2]?.title).toBe('Licenca ističe sutra');
    expect(buildLicenseView({ ...base, periodEnd: endIn(15) }, NOW).banner).toBeNull();
  });

  it('an expired date is never shown as active and hides modules', () => {
    const v = buildLicenseView({ ...base, periodEnd: endIn(-1) }, NOW);
    expect(v.active).toBe(false);
    expect(v.statusLabel).toBe('Istekla');
    expect(v.banner?.level).toBe('expired');
    expect(v.modules).toEqual([]);
  });

  it('a server EXPIRED state wins over a future date', () => {
    const v = buildLicenseView({ ...base, state: 'EXPIRED' }, NOW);
    expect(v.active).toBe(false);
    expect(v.banner?.level).toBe('expired');
  });

  it('active licence lists modules and limits, unlimited spelled out', () => {
    const v = buildLicenseView(
      { ...base, limits: [{ key: 'devices', label: 'Uređaji', limit: null, used: null }] },
      NOW
    );
    expect(v.active).toBe(true);
    expect(v.modules).toEqual(['Narudžbine']);
    expect(v.limits[0].text).toBe('Uređaji: – / bez ograničenja');
  });

  it('unknown expiry is stated, not invented', () => {
    const v = buildLicenseView({ ...base, periodEnd: null }, NOW);
    expect(v.expiryText).toBe('Datum isteka nije poznat');
    expect(v.banner).toBeNull();
  });
});
