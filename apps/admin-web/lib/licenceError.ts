import { BLOCKED_TEXT } from '@/lib/licence';

/** A GET refused by the licence guard (api/client.ts tags every 402 with status). */
export function isLicenceError(err: unknown): err is Error & { status: 402 } {
  return err instanceof Error && (err as { status?: unknown }).status === 402;
}

/** Serbian licence text for a 402 (already set by api/client.ts), otherwise `fallback` (may be null). */
export function licenceErrorText<F>(err: unknown, fallback: F): string | F {
  return isLicenceError(err) ? err.message || BLOCKED_TEXT : fallback;
}
