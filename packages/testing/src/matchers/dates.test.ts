import { describe, it, expect } from 'vitest';
import { toBeWithinMsOf, toBeRecent, toBeRecentPast, toBeSameDay } from './dates';

describe('toBeWithinMsOf', () => {
  it('passes when the difference is within the tolerance', () => {
    expect(toBeWithinMsOf(1000, 1500, 1000).pass).toBe(true);
  });

  it('fails when the difference exceeds the tolerance', () => {
    expect(toBeWithinMsOf(1000, 3000, 500).pass).toBe(false);
  });

  it('accepts ISO strings and Date instances interchangeably', () => {
    const a = new Date('2024-01-01T00:00:00.000Z');
    const b = '2024-01-01T00:00:00.500Z';
    expect(toBeWithinMsOf(a, b, 1000).pass).toBe(true);
  });

  it('fails (does not throw) on unparseable input', () => {
    expect(toBeWithinMsOf('not-a-date', Date.now(), 1000).pass).toBe(false);
  });
});

describe('toBeRecent', () => {
  it('passes for a timestamp from right now', () => {
    expect(toBeRecent(new Date().toISOString()).pass).toBe(true);
  });

  it('fails for a timestamp far in the past beyond maxDays', () => {
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    expect(toBeRecent(old, 1).pass).toBe(false);
  });

  it('respects a custom maxDays window', () => {
    const fourDaysAgo = new Date(Date.now() - 4 * 86_400_000).toISOString();
    expect(toBeRecent(fourDaysAgo, 1).pass).toBe(false);
    expect(toBeRecent(fourDaysAgo, 5).pass).toBe(true);
  });
});

describe('toBeRecentPast', () => {
  it('passes for a timestamp within the window and in the past', () => {
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
    expect(toBeRecentPast(anHourAgo, 1).pass).toBe(true);
  });

  it('fails for a timestamp in the future (unlike toBeRecent)', () => {
    const inTheFuture = new Date(Date.now() + 3_600_000).toISOString();
    expect(toBeRecentPast(inTheFuture, 1).pass).toBe(false);
  });
});

describe('toBeSameDay', () => {
  it('passes for two timestamps on the same UTC calendar day', () => {
    expect(toBeSameDay('2024-06-01T01:00:00.000Z', '2024-06-01T23:00:00.000Z').pass).toBe(true);
  });

  it('fails for timestamps that cross a UTC day boundary', () => {
    expect(toBeSameDay('2024-06-01T23:59:00.000Z', '2024-06-02T00:01:00.000Z').pass).toBe(false);
  });
});
