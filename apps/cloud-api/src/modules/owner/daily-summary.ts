import { timingSafeEqual } from 'crypto';

/** Local wall-clock hour and YYYY-MM-DD for `now` in `timeZone`; null if the zone is invalid. */
export function localClock(now: Date, timeZone: string): { hour: number; date: string } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return { hour: Number(get('hour')), date: `${get('year')}-${get('month')}-${get('day')}` };
  } catch {
    // A bad locations.timezone must skip that location, not abort the whole run.
    return null;
  }
}

/** The local business date when the 23:00 summary is due for this zone, else null. */
export function isDailySummaryDue(now: Date, timeZone: string): string | null {
  const clock = localClock(now, timeZone);
  return clock && clock.hour === 23 ? clock.date : null;
}

/** Constant-time comparison that tolerates different lengths. */
export function tokensMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  // The length check leaks only the length, never the content.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
