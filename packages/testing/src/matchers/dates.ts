/**
 * Date comparison matchers.
 *
 * Domain values are stored as ISO-8601 strings (`new Date().toISOString()`),
 * so comparing two separately-created timestamps with `toBe` is flaky. These
 * matchers make time-based assertions explicit and stable.
 */

const DAY_MS = 86_400_000;

function toMillis(value: unknown): number | null {
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return null;
}

/**
 * Asserts `received` (ISO string / Date / epoch ms) is within `maxMs`
 * milliseconds of `expected`.
 */
export const toBeWithinMsOf = (received: unknown, expected: unknown, maxMs: number) => {
  const r = toMillis(received);
  const e = toMillis(expected);
  const pass = r !== null && e !== null && Math.abs(r - e) <= maxMs;

  return {
    pass,
    message: () =>
      pass
        ? `expected ${String(received)} not to be within ${maxMs}ms of ${String(expected)}`
        : `expected ${String(received)} to be within ${maxMs}ms of ${String(expected)} (actual diff ${r !== null && e !== null ? Math.abs(r - e) : 'N/A'}ms)`,
  };
};

/**
 * Asserts `received` is at most `days` old relative to `now`.
 */
export const toBeRecent = (received: unknown, maxDays = 1) => {
  const r = toMillis(received);
  const now = Date.now();
  const pass = r !== null && r >= now - maxDays * DAY_MS && r <= now + maxDays * DAY_MS;

  return {
    pass,
    message: () =>
      pass
        ? `expected ${String(received)} not to be within the last ${maxDays} day(s)`
        : `expected ${String(received)} to be within the last ${maxDays} day(s)`,
  };
};

/**
 * Asserts `received` falls within `days` days before `now` (a point in the
 * past, e.g. `createdAt` of an entity created recently).
 */
export const toBeRecentPast = (received: unknown, maxDays = 1) => {
  const r = toMillis(received);
  const now = Date.now();
  const pass = r !== null && r >= now - maxDays * DAY_MS && r <= now;

  return {
    pass,
    message: () =>
      pass
        ? `expected ${String(received)} not to be within the last ${maxDays} day(s) in the past`
        : `expected ${String(received)} to be within the last ${maxDays} day(s) in the past`,
  };
};

/**
 * Asserts two dates represent the same calendar day (UTC).
 */
export const toBeSameDay = (received: unknown, expected: unknown) => {
  const r = toMillis(received);
  const e = toMillis(expected);
  const same =
    r !== null &&
    e !== null &&
    new Date(r).toISOString().slice(0, 10) === new Date(e).toISOString().slice(0, 10);

  return {
    pass: same,
    message: () =>
      same
        ? `expected ${String(received)} and ${String(expected)} not to be the same day`
        : `expected ${String(received)} and ${String(expected)} to be the same day`,
  };
};

export const dateMatchers = {
  toBeWithinMsOf,
  toBeRecent,
  toBeRecentPast,
  toBeSameDay,
};
