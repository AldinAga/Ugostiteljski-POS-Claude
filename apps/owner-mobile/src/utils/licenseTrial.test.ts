import { describe, expect, it } from 'vitest';
import { buildLicenseView, type LicenseStatus } from './license';

const NOW = new Date('2026-12-20T10:00:00Z');
const DAY = 86_400_000;
const base: LicenseStatus = {
  state: 'VALID',
  currentPeriodEnd: '2027-06-01T00:00:00Z',
  graceUntil: null,
  modules: ['orders'],
  limits: {},
};
// Belgrade noon, n calendar days after NOW (winter, +1 h)
const endIn = (n: number) => new Date(Date.parse('2026-12-20T11:00:00Z') + n * DAY).toISOString();
const view = (over: object, ctx = {}) =>
  buildLicenseView({ ...base, ...over } as LicenseStatus, NOW, ctx);

describe('trial licence (GET /licence/status trial, PR 668)', () => {
  it('trial true names itself with the Belgrade calendar days', () => {
    expect(view({ trial: true, currentPeriodEnd: endIn(0) }).banner?.title).toBe(
      'Probna licenca ističe danas'
    );
    expect(view({ trial: true, currentPeriodEnd: endIn(1) }).banner?.title).toBe(
      'Probna licenca ističe sutra'
    );
    expect(view({ trial: true, currentPeriodEnd: endIn(5) }).banner?.title).toBe(
      'Probna licenca ističe 25.12.2026.'
    );
    expect(view({ trial: true, currentPeriodEnd: endIn(10) }).banner?.title).toBe(
      'Probna licenca ističe za 10 dana'
    );
  });

  it('warns below 14 days and stays quiet from 14, but the status line still says trial', () => {
    expect(view({ trial: true, currentPeriodEnd: endIn(13) }).banner).not.toBeNull();
    const v = view({ trial: true, currentPeriodEnd: endIn(14) });
    expect(v.banner).toBeNull();
    expect(v.statusLabel).toBe('Probna licenca, ističe za 14 dana');
  });

  it.each([false, undefined, 'true', 1, null, 'yes'])('trial=%s is not a trial', (trial) => {
    const v = view({ trial, currentPeriodEnd: endIn(5) });
    expect(v.banner?.title).toBe('Licenca ističe 25.12.2026.');
    expect(v.statusLabel).toBe('Licenca je aktivna');
  });

  it('a trial flag never turns an expired or missing licence into a trial', () => {
    expect(view({ trial: true, state: 'EXPIRED' }).banner?.title).not.toMatch(/Probna/);
    expect(view({ trial: true, state: 'NONE' }).banner?.title).not.toMatch(/Probna/);
  });

  it('a cached trial is marked unconfirmed, never green', () => {
    const v = view(
      { trial: true, currentPeriodEnd: endIn(5) },
      { offline: true, fetchedAt: NOW.getTime() }
    );
    expect(v.active).toBe(false);
    expect(v.banner?.message).toMatch(/nije potvrđen/);
    expect(v.statusLabel).not.toMatch(/^Probna licenca,/);
  });
});
