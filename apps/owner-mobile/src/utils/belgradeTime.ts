/**
 * Europe/Belgrade wall-clock helpers without Intl/ICU (Hermes may lack the data for `timeZone`).
 * Everything the owner sees or sends to the API as a day follows the shop's day, never the
 * phone's time zone or clock offset.
 */

export const DAY_MS = 86_400_000;

/** 01:00 UTC on the last Sunday of the month: when EU summer time starts (March) and ends (October). */
function lastSundayAt01Utc(year: number, month: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, lastDay.getUTCDate() - lastDay.getUTCDay(), 1);
}

/**
 * Europe/Belgrade's offset from UTC in ms: +1 h in winter, +2 h from the last Sunday of March to
 * the last Sunday of October.
 */
export function belgradeOffsetMs(at: Date): number {
  const t = at.getTime();
  const year = at.getUTCFullYear();
  const summer = t >= lastSundayAt01Utc(year, 2) && t < lastSundayAt01Utc(year, 9);
  return (summer ? 2 : 1) * 3_600_000;
}

export interface BelgradeParts {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
}

/** Belgrade wall-clock fields of an instant; null for an invalid date. */
export function belgradeParts(at: Date): BelgradeParts | null {
  if (Number.isNaN(at.getTime())) return null;
  // Shift to Belgrade wall-clock time, then read it with the UTC getters.
  const l = new Date(at.getTime() + belgradeOffsetMs(at));
  return {
    year: l.getUTCFullYear(),
    month: l.getUTCMonth() + 1,
    day: l.getUTCDate(),
    hours: l.getUTCHours(),
    minutes: l.getUTCMinutes(),
    seconds: l.getUTCSeconds(),
  };
}

/** Belgrade calendar day of an instant as 'YYYY-MM-DD'; null for an invalid date. */
export function belgradeDay(at: Date): string | null {
  const p = belgradeParts(at);
  if (!p) return null;
  const z = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${z(p.month)}-${z(p.day)}`;
}

/** Belgrade calendar day `back` days before that of `at`, as 'YYYY-MM-DD'; null for an invalid date. */
export function belgradeDayMinus(at: Date, back: number): string | null {
  const p = belgradeParts(at);
  if (!p) return null;
  // Pure calendar arithmetic on a UTC date: no DST in it.
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - back));
  const z = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${z(d.getUTCMonth() + 1)}-${z(d.getUTCDate())}`;
}
