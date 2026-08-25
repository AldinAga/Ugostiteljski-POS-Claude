/**
 * Narrowing helpers for values caught in `catch`.
 *
 * Under `useUnknownInCatchVariables` a caught value is `unknown`, which is the
 * truth: `throw` accepts any value, so a caught thing is not necessarily an
 * Error. Reaching straight for `err.message` or `err.code` is how an original
 * failure gets replaced by a confusing secondary TypeError in the handler that
 * was supposed to report it.
 *
 * `err?.message` is NOT sufficient: optional chaining guards null/undefined,
 * not "this is a string" or "this is a plain object with no message".
 */

/** Best-effort human-readable message for an arbitrary thrown value. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * True when `err` (or the error it wraps via `cause`) is a Postgres driver
 * error carrying `code`.
 *
 * The `cause` unwrap matters: drizzle re-throws the underlying node-postgres
 * error directly in most paths, but wraps it in some, so a check that only
 * looks at the top level misses the wrapped case and silently degrades a
 * friendly 409 into a 500.
 */
export function hasPgErrorCode(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const top = (err as { code?: unknown }).code;
  if (top === code) return true;
  const cause = (err as { cause?: unknown }).cause;
  if (!cause || typeof cause !== 'object') return false;
  return (cause as { code?: unknown }).code === code;
}
