/**
 * Date/time generators for test fixtures.
 *
 * Domain timestamps are ISO-8601 strings (`new Date().toISOString()`). These
 * helpers produce deterministic, recent timestamps so tests are stable and
 * readable.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * Returns an ISO timestamp for "now" (truncated to seconds for cleaner
 * snapshots).
 */
export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Returns an ISO timestamp `days` days ago.
 */
export function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

/**
 * Returns an ISO timestamp `hours` hours ago.
 */
export function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

/**
 * Returns an ISO timestamp `minutes` minutes ago.
 */
export function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * MINUTE_MS).toISOString();
}

/**
 * Returns an ISO timestamp `days` days in the future.
 */
export function daysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

/**
 * Returns a range `[start, end]` where `start` is `days` days ago and `end` is
 * now.
 */
export function recentRange(days = 7): { start: string; end: string } {
  return {
    start: daysAgo(days),
    end: nowIso(),
  };
}

/**
 * Returns an array of `count` ISO timestamps spaced `stepMs` apart, ending at
 * `now`.
 */
export function isoSequence(count: number, stepMs = DAY_MS): string[] {
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.now() - (count - 1 - i) * stepMs).toISOString()
  );
}

/**
 * Parses an ISO string into a Date. Throws on invalid input (tests should fail
 * fast rather than silently return `Invalid Date`).
 */
export function parseIso(iso: string): Date {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${iso}`);
  }
  return d;
}

/**
 * Returns the start of the current day (UTC) as ISO string.
 */
export function startOfToday(): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

/**
 * Returns the start of `days` days ago (UTC) as ISO string.
 */
export function startOfDaysAgo(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}
