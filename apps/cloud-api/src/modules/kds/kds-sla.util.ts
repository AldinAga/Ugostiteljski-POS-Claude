/**
 * SLA threshold defaults and coercion logic, shared between `KdsService`
 * (live board alerting) and the analytics module's KDS SLA breach report.
 * Extracted so both call sites apply the exact same numeric-validation rule
 * — a mismatch here would make the analytics report silently disagree with
 * what the live board actually alerts on, which defeats the report's whole
 * purpose.
 *
 * Defaults picked as a generic middle ground between FAZA 3's own two
 * worked examples (bar.coffee 180/300, kitchen.hot 900/1200) — operators
 * should override per-station via `kitchenStations.settings`.
 */
export const DEFAULT_SLA_WARNING_SECONDS = 600;
export const DEFAULT_SLA_CRITICAL_SECONDS = 900;

/**
 * A value counts only if it coerces to a finite number greater than zero —
 * a stored `0`, a negative number, `NaN`, or a non-numeric JSON value all
 * fall back to `fallback` (matching what live KDS alerting does; a naive
 * SQL `COALESCE` would NOT reproduce this, since those values are not
 * NULL).
 */
export function positiveNumberOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getStationSlaThresholds(station: {
  settings?: unknown;
}): {
  warningSeconds: number;
  criticalSeconds: number;
} {
  const settings = (station?.settings ?? {}) as Record<string, unknown>;
  return {
    warningSeconds: positiveNumberOr(settings.slaWarningSeconds, DEFAULT_SLA_WARNING_SECONDS),
    criticalSeconds: positiveNumberOr(settings.slaCriticalSeconds, DEFAULT_SLA_CRITICAL_SECONDS),
  };
}
