/**
 * The event's occurredAt as a Date. The gateway sends its outbox row's SQLite `created_at`
 * ("YYYY-MM-DD HH:MM:SS", UTC, no zone suffix); `new Date()` would read that as LOCAL time, so it
 * is pinned to UTC explicitly. Null when absent or unparseable.
 */
export function parseEventTime(value: string | undefined): Date | null {
  if (!value) return null;
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value);
  const date = new Date(sqlite ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isNaN(date.getTime()) ? null : date;
}
