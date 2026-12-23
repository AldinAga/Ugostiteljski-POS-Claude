import axios from 'axios';

export const RATE_LIMIT_DEFAULT_MS = 5_000;
export const RATE_LIMIT_MAX_MS = 30_000;

export function isRateLimited(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 429;
}

/**
 * How long to wait after a 429: the Retry-After header in seconds when the server sent one,
 * otherwise 5 s, never more than 30 s so a bad header cannot freeze the page.
 * shortcut: an HTTP-date Retry-After is treated as missing; cloud-api only sends seconds.
 */
export function retryAfterHeaderMs(err: unknown): number | undefined {
  const raw = axios.isAxiosError(err)
    ? (err.response?.headers as Record<string, unknown> | undefined)?.['retry-after']
    : undefined;
  const seconds = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(seconds * 1000, RATE_LIMIT_MAX_MS);
}

export const retryAfterMs = (err: unknown): number =>
  retryAfterHeaderMs(err) ?? RATE_LIMIT_DEFAULT_MS;
