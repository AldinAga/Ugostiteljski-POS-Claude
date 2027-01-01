import { describe, it, expect } from 'vitest';
import {
  DEFAULT_STALE_AFTER_MS,
  describeFreshness,
  formatClock,
  formatClockShort,
  freshnessAccessibilityLabel,
  isOfflineError,
} from './freshness';

/**
 * Phase 6 §38 (data freshness) / §39 (offline owner mobile).
 *
 * The rule these pin down is "never present stale or cached numbers as live",
 * so the interesting assertions are about which state wins when signals
 * conflict — not about the exact wording.
 */

const NOW = new Date('2026-08-22T20:14:32Z').getTime();

describe('isOfflineError', () => {
  it('treats a server response as NOT offline, whatever the status', () => {
    expect(isOfflineError({ response: { status: 500 } })).toBe(false);
    expect(isOfflineError({ response: { status: 403 }, request: {} })).toBe(false);
  });

  it('recognises axios transport failure codes', () => {
    expect(isOfflineError({ code: 'ERR_NETWORK' })).toBe(true);
    expect(isOfflineError({ code: 'ECONNABORTED' })).toBe(true);
    expect(isOfflineError({ code: 'ETIMEDOUT' })).toBe(true);
  });

  it('treats an issued-but-unanswered request as offline', () => {
    expect(isOfflineError({ request: {} })).toBe(true);
  });

  it('falls back to the message text', () => {
    expect(isOfflineError({ message: 'Network Error' })).toBe(true);
    expect(isOfflineError({ message: 'timeout of 30000ms exceeded' })).toBe(true);
    expect(isOfflineError({ message: 'Unprocessable entity' })).toBe(false);
  });

  it('is safe on non-error values', () => {
    expect(isOfflineError(null)).toBe(false);
    expect(isOfflineError(undefined)).toBe(false);
    expect(isOfflineError('boom')).toBe(false);
  });
});

describe('describeFreshness', () => {
  it('reports live data fetched just now', () => {
    const result = describeFreshness({ lastUpdatedAt: NOW - 1000, now: NOW, offline: false });
    expect(result.state).toBe('live');
    expect(result.detail).toContain('Ažurirano');
  });

  it('flags data older than the stale window as delayed, not live', () => {
    const result = describeFreshness({
      lastUpdatedAt: NOW - DEFAULT_STALE_AFTER_MS - 1,
      now: NOW,
      offline: false,
    });
    expect(result.state).toBe('delayed');
    expect(result.label).toBe('Podaci kasne');
  });

  it('keeps data just inside the stale window live', () => {
    const result = describeFreshness({
      lastUpdatedAt: NOW - DEFAULT_STALE_AFTER_MS + 1,
      now: NOW,
      offline: false,
    });
    expect(result.state).toBe('live');
  });

  it('lets offline win over freshness — §39: cached is cached even if recent', () => {
    const result = describeFreshness({ lastUpdatedAt: NOW - 500, now: NOW, offline: true });
    expect(result.state).toBe('offline');
    expect(result.label).toBe(`Podaci od ${formatClockShort(NOW - 500)}`);
    expect(result.label).toMatch(/^Podaci od \d{2}:\d{2}$/);
    expect(result.detail).toContain('do sledećeg uspešnog osvežavanja');
  });

  it('says so when offline with nothing cached at all', () => {
    const result = describeFreshness({ lastUpdatedAt: null, now: NOW, offline: true });
    expect(result.state).toBe('offline');
    expect(result.label).toBe('OFFLINE PODACI');
    expect(result.detail).toBe('Nema keširanih podataka');
  });

  it('does not claim liveness before the first successful fetch', () => {
    const result = describeFreshness({ lastUpdatedAt: null, now: NOW, offline: false });
    expect(result.state).not.toBe('live');
  });

  it('honours a custom stale window', () => {
    const result = describeFreshness({
      lastUpdatedAt: NOW - 2000,
      now: NOW,
      offline: false,
      staleAfterMs: 1000,
    });
    expect(result.state).toBe('delayed');
  });
});

describe('formatClock', () => {
  it('renders hours, minutes and seconds', () => {
    expect(formatClock(NOW)).toMatch(/\d{2}[:.]\d{2}[:.]\d{2}/);
  });

  it('degrades gracefully on an unparsable timestamp', () => {
    expect(formatClock('not-a-date')).toBe('--:--:--');
  });
});

describe('freshnessAccessibilityLabel', () => {
  it('spells the state out for screen readers rather than relying on colour', () => {
    const freshness = describeFreshness({ lastUpdatedAt: NOW, now: NOW, offline: true });
    const label = freshnessAccessibilityLabel(freshness);
    expect(label).toContain('Stanje podataka');
    expect(label).toContain('Podaci od ');
  });
});

describe('describeFreshness under a licence lock', () => {
  it('names the licence, not connectivity, when nothing is cached', () => {
    const r = describeFreshness({
      lastUpdatedAt: null,
      now: NOW,
      offline: true,
      licenceLocked: true,
    });
    expect(r.label).toBe('LICENCA ZAKLJUČANA');
  });
  it('keeps OFFLINE PODACI for a real connectivity failure', () => {
    const r = describeFreshness({ lastUpdatedAt: null, now: NOW, offline: true });
    expect(r.label).toBe('OFFLINE PODACI');
  });
});

describe('describeFreshness with data from an earlier day', () => {
  const today = new Date('2026-12-23T09:05:00.000+01:00').getTime();
  const earlier = new Date('2026-12-20T14:20:00.000+01:00').getTime();

  it('offline label carries the date, so Podaci od 14:20 is not read as today', () => {
    const r = describeFreshness({ lastUpdatedAt: earlier, now: today, offline: true });
    expect(r.label).toBe('Podaci od 20.12. 14:20');
  });

  it('Podaci kasne detail carries the date', () => {
    const r = describeFreshness({ lastUpdatedAt: earlier, now: today, offline: false });
    expect(r.label).toBe('Podaci kasne');
    expect(r.detail).toBe('Poslednja sinhronizacija: 20.12. 14:20');
  });

  it('data from today shows the time only', () => {
    const at = new Date('2026-12-23T01:02:00.000+01:00').getTime();
    expect(describeFreshness({ lastUpdatedAt: at, now: today, offline: true }).label).toBe(
      'Podaci od 01:02'
    );
  });

  it('a phone clock set back (now before the timestamp) never shows a date', () => {
    const r = describeFreshness({ lastUpdatedAt: today + 2 * 86400000, now: today, offline: true });
    expect(r.label).toMatch(/^Podaci od \d{2}:\d{2}$/);
  });
});
