import { afterEach, describe, expect, it, vi } from 'vitest';
import { presetRange, toBusinessDate } from '../api/analyticsApi';
import { lastNDays } from '../api/cashApi';
import { formatClock, formatStamp } from './freshness';
import { formatDate, formatTime } from './index';

// All instants are UTC ISO strings, so the expected Belgrade text is the same under any phone TZ.
afterEach(() => {
  vi.useRealTimers();
});

vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }));

describe('formatDate / formatTime follow Europe/Belgrade', () => {
  it('winter is UTC+1', () => {
    expect(formatDate('2026-01-15T10:05:00Z')).toBe('15.01.2026.');
    expect(formatDate('2026-01-15T10:05:00Z', 'long')).toBe('15. jan 2026. u 11:05');
    expect(formatTime('2026-01-15T10:05:00Z')).toBe('11:05');
  });

  it('summer is UTC+2', () => {
    expect(formatDate('2026-07-10T10:05:00Z', 'long')).toBe('10. jul 2026. u 12:05');
    expect(formatTime(new Date('2026-07-10T10:05:00Z'))).toBe('12:05');
  });

  it('22:30Z to 23:30Z moves the day in winter', () => {
    expect(formatDate('2026-12-22T22:30:00Z', 'long')).toBe('22. dec 2026. u 23:30');
    expect(formatDate('2026-12-22T23:30:00Z')).toBe('23.12.2026.');
    expect(formatDate('2026-12-22T23:30:00Z', 'long')).toBe('23. dec 2026. u 00:30');
  });

  it('the day moves at 22:00Z in summer', () => {
    expect(formatDate('2026-07-10T21:59:00Z')).toBe('10.07.2026.');
    expect(formatDate('2026-07-10T22:00:00Z')).toBe('11.07.2026.');
  });

  it('switches to summer time on the last Sunday of March (01:00Z)', () => {
    expect(formatClock('2026-03-29T00:59:59Z')).toBe('01:59:59');
    expect(formatClock('2026-03-29T01:00:00Z')).toBe('03:00:00');
  });

  it('switches back to winter time on the last Sunday of October (01:00Z)', () => {
    expect(formatClock('2026-10-25T00:59:59Z')).toBe('02:59:59');
    expect(formatClock('2026-10-25T01:00:00Z')).toBe('02:00:00');
  });

  it('an invalid date stays a dash', () => {
    expect(formatDate('nope')).toBe('–');
    expect(formatDate('nope', 'long')).toBe('–');
    expect(formatTime('nope')).toBe('–');
    expect(formatClock('nope')).toBe('--:--:--');
  });
});

describe('"today" and "last N days" use the Belgrade calendar day, not the phone clock', () => {
  it('just before Belgrade midnight (winter) is still the 22nd', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T22:59:00Z'));
    expect(toBusinessDate(new Date())).toBe('2026-12-22');
    expect(presetRange(7)).toEqual({ from: '2026-12-16', to: '2026-12-22' });
    expect(lastNDays(7)).toEqual({ from: '2026-12-16', to: '2026-12-22' });
  });

  it('after Belgrade midnight (winter) it is the 23rd, even where the phone still says the 22nd', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T23:00:00Z'));
    expect(toBusinessDate(new Date())).toBe('2026-12-23');
    expect(presetRange(7)).toEqual({ from: '2026-12-17', to: '2026-12-23' });
    expect(lastNDays(7)).toEqual({ from: '2026-12-17', to: '2026-12-23' });
    expect(presetRange(1)).toEqual({ from: '2026-12-23', to: '2026-12-23' });
  });

  it('summer midnight is 22:00Z', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T21:59:00Z'));
    expect(presetRange(3)).toEqual({ from: '2026-07-08', to: '2026-07-10' });
    vi.setSystemTime(new Date('2026-07-10T22:00:00Z'));
    expect(presetRange(3)).toEqual({ from: '2026-07-09', to: '2026-07-11' });
  });

  it('crosses month and year boundaries', () => {
    expect(presetRange(30, new Date('2026-12-31T23:30:00Z'))).toEqual({
      from: '2026-12-03',
      to: '2027-01-01',
    });
    expect(lastNDays(7, new Date('2028-03-03T10:00:00Z'))).toEqual({
      from: '2028-02-26',
      to: '2028-03-03',
    });
  });

  it('counts calendar days across the DST switch', () => {
    // 29 Mar 2026 has 23 hours; 3 days back is still 27 Mar.
    expect(presetRange(3, new Date('2026-03-29T10:00:00Z'))).toEqual({
      from: '2026-03-27',
      to: '2026-03-29',
    });
    expect(lastNDays(3, new Date('2026-10-25T10:00:00Z'))).toEqual({
      from: '2026-10-23',
      to: '2026-10-25',
    });
  });
});

describe('formatStamp compares Belgrade days', () => {
  it('23:30 Belgrade yesterday carries the date at 00:30 Belgrade today', () => {
    const ts = Date.parse('2026-12-22T22:30:00Z');
    const now = Date.parse('2026-12-22T23:30:00Z');
    expect(formatStamp(ts, now)).toBe('22.12. 23:30');
  });

  it('the same Belgrade day shows the time only', () => {
    const ts = Date.parse('2026-12-22T23:10:00Z'); // 00:10 on the 23rd
    const now = Date.parse('2026-12-23T20:00:00Z'); // 21:00 on the 23rd
    expect(formatStamp(ts, now)).toBe('00:10');
  });
});
