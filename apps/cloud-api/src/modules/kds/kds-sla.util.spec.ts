import {
  DEFAULT_SLA_CRITICAL_SECONDS,
  DEFAULT_SLA_WARNING_SECONDS,
  getStationSlaThresholds,
  positiveNumberOr,
} from './kds-sla.util';

describe('positiveNumberOr', () => {
  it('vraća vrednost kada je finite i > 0', () => {
    expect(positiveNumberOr(120, 999)).toBe(120);
    expect(positiveNumberOr(12.5, 999)).toBe(12.5);
  });

  it.each([0, -5, NaN, 'not-a-number', null, undefined, {}])(
    'vraća fallback za nevažeću vrednost: %p',
    (value) => {
      expect(positiveNumberOr(value, 999)).toBe(999);
    }
  );
});

describe('getStationSlaThresholds', () => {
  it('koristi globalne default-e kada stanica nema settings', () => {
    expect(getStationSlaThresholds({})).toEqual({
      warningSeconds: DEFAULT_SLA_WARNING_SECONDS,
      criticalSeconds: DEFAULT_SLA_CRITICAL_SECONDS,
    });
  });

  it('koristi per-stanica override kada je validan', () => {
    expect(
      getStationSlaThresholds({ settings: { slaWarningSeconds: 180, slaCriticalSeconds: 300 } })
    ).toEqual({ warningSeconds: 180, criticalSeconds: 300 });
  });

  it('pada nazad na default kada je override nevažeći (0/negativan/NaN/ne-numerički)', () => {
    expect(
      getStationSlaThresholds({ settings: { slaCriticalSeconds: 0 } }).criticalSeconds
    ).toBe(DEFAULT_SLA_CRITICAL_SECONDS);
    expect(
      getStationSlaThresholds({ settings: { slaCriticalSeconds: -5 } }).criticalSeconds
    ).toBe(DEFAULT_SLA_CRITICAL_SECONDS);
    expect(
      getStationSlaThresholds({ settings: { slaCriticalSeconds: 'oops' } }).criticalSeconds
    ).toBe(DEFAULT_SLA_CRITICAL_SECONDS);
  });

  it('prihvata ne-celobrojan pozitivan override (npr. 12.5)', () => {
    expect(
      getStationSlaThresholds({ settings: { slaCriticalSeconds: 12.5 } }).criticalSeconds
    ).toBe(12.5);
  });
});
