import { localBusinessDate } from './business-date';

describe('localBusinessDate', () => {
  it('00:30 in Belgrade (winter, UTC+1) is already the new day, UTC still the old one', () => {
    const now = new Date('2026-12-27T23:30:00Z');
    expect(now.toISOString().slice(0, 10)).toBe('2026-12-27');
    expect(localBusinessDate(now, 'Europe/Belgrade')).toBe('2026-12-28');
  });

  it('in summer (UTC+2) 22:30 UTC is already the next local day', () => {
    expect(localBusinessDate(new Date('2026-07-10T22:30:00Z'), 'Europe/Belgrade')).toBe(
      '2026-07-11'
    );
  });

  it('just before local midnight is still the same day', () => {
    expect(localBusinessDate(new Date('2026-12-27T22:59:00Z'), 'Europe/Belgrade')).toBe(
      '2026-12-27'
    );
  });

  it("uses the location's own zone, not Belgrade's", () => {
    expect(localBusinessDate(new Date('2026-12-27T23:30:00Z'), 'America/New_York')).toBe(
      '2026-12-27'
    );
  });

  it('an invalid or missing zone falls back to Belgrade instead of failing', () => {
    const now = new Date('2026-12-27T23:30:00Z');
    expect(localBusinessDate(now, 'Not/AZone')).toBe('2026-12-28');
    expect(localBusinessDate(now, null)).toBe('2026-12-28');
  });
});
