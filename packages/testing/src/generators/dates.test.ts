import { describe, it, expect } from 'vitest';
import {
  nowIso,
  daysAgo,
  hoursAgo,
  minutesAgo,
  daysFromNow,
  recentRange,
  isoSequence,
  parseIso,
  startOfToday,
  startOfDaysAgo,
} from './dates';

describe('relative timestamp generators', () => {
  it('nowIso returns a timestamp very close to now', () => {
    const diff = Math.abs(Date.now() - new Date(nowIso()).getTime());
    expect(diff).toBeLessThan(1000);
  });

  it('daysAgo / hoursAgo / minutesAgo move backwards from now by the right amount', () => {
    expect(Date.now() - new Date(daysAgo(1)).getTime()).toBeCloseTo(86_400_000, -3);
    expect(Date.now() - new Date(hoursAgo(2)).getTime()).toBeCloseTo(2 * 3_600_000, -3);
    expect(Date.now() - new Date(minutesAgo(30)).getTime()).toBeCloseTo(30 * 60_000, -3);
  });

  it('daysFromNow moves forward from now', () => {
    const diff = new Date(daysFromNow(3)).getTime() - Date.now();
    expect(diff).toBeCloseTo(3 * 86_400_000, -3);
  });
});

describe('recentRange', () => {
  it('start is `days` before end, defaulting to 7', () => {
    const { start, end } = recentRange();
    const diff = new Date(end).getTime() - new Date(start).getTime();
    expect(diff).toBeCloseTo(7 * 86_400_000, -3);
  });

  it('respects a custom day count', () => {
    const { start, end } = recentRange(2);
    const diff = new Date(end).getTime() - new Date(start).getTime();
    expect(diff).toBeCloseTo(2 * 86_400_000, -3);
  });
});

describe('isoSequence', () => {
  it('returns `count` timestamps, the last one ending at (approximately) now', () => {
    const seq = isoSequence(5, 1000);
    expect(seq).toHaveLength(5);
    expect(Date.now() - new Date(seq[4]).getTime()).toBeLessThan(1000);
  });

  it('spaces entries by stepMs, in ascending order', () => {
    const seq = isoSequence(4, 60_000);
    for (let i = 1; i < seq.length; i++) {
      const diff = new Date(seq[i]).getTime() - new Date(seq[i - 1]).getTime();
      expect(diff).toBeCloseTo(60_000, -3);
    }
  });
});

describe('parseIso', () => {
  it('parses a valid ISO timestamp into a Date', () => {
    const d = parseIso('2024-01-01T00:00:00.000Z');
    expect(d.getUTCFullYear()).toBe(2024);
  });

  it('throws on an invalid timestamp instead of returning Invalid Date silently', () => {
    expect(() => parseIso('not-a-timestamp')).toThrow('Invalid ISO timestamp');
  });
});

describe('startOfToday / startOfDaysAgo', () => {
  it('startOfToday is midnight UTC', () => {
    const d = new Date(startOfToday());
    expect(d.getUTCHours()).toBe(0);
    expect(d.getUTCMinutes()).toBe(0);
    expect(d.getUTCSeconds()).toBe(0);
  });

  it('startOfDaysAgo is midnight UTC, N days before today', () => {
    const today = new Date(startOfToday());
    const threeDaysAgo = new Date(startOfDaysAgo(3));
    expect(today.getTime() - threeDaysAgo.getTime()).toBe(3 * 86_400_000);
  });
});
