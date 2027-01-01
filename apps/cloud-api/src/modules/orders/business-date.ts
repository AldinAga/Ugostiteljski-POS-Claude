/** Used when a location has no usable timezone: the column default. */
export const DEFAULT_BUSINESS_TIMEZONE = 'Europe/Belgrade';

/**
 * The calendar day at `now` in the location's own timezone (YYYY-MM-DD). The analytics group by
 * this value, so it must be the restaurant's day, not UTC's: 00:30 in Belgrade belongs to the new
 * day, while the UTC date is still yesterday. An invalid zone name falls back to the default
 * instead of failing an order.
 */
export function localBusinessDate(now: Date, timezone: string | null | undefined): string {
  for (const tz of [timezone, DEFAULT_BUSINESS_TIMEZONE]) {
    if (!tz) continue;
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now);
    } catch {
      // RangeError: not an IANA zone; try the fallback.
    }
  }
  return now.toISOString().slice(0, 10);
}
