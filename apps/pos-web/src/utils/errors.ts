import { AxiosError } from 'axios';
import { licenceLockMessage, licenceLockOf } from './licenceLock';

interface ApiErrorBody {
  message?: string | string[];
}

function isAxiosError(error: unknown): error is AxiosError<ApiErrorBody> {
  return (
    !!error && typeof error === 'object' && 'isAxiosError' in (error as Record<string, unknown>)
  );
}

/**
 * Extracts a user-facing message from an API/network error. cloud-api's
 * global error filter returns `{ message: string | string[] }`, so we
 * prefer that; otherwise we fall back to network/timeout-specific text so
 * the UI never silently hangs or shows nothing on failure.
 */
export function extractErrorMessage(error: unknown, fallback = 'Došlo je do greške'): string {
  // A locked licence is told apart by code, and its own words win over whatever the body's
  // `message` says: the till promises what still works, the server's text does not.
  const lock = licenceLockOf(error);
  if (lock) return licenceLockMessage(lock);
  if (isAxiosError(error)) {
    const data = error.response?.data;
    if (data?.message) {
      return Array.isArray(data.message) ? data.message.join(', ') : data.message;
    }
    if (error.code === 'ECONNABORTED') {
      return 'Isteklo je vreme čekanja na odgovor servera. Proverite mrežu i pokušajte ponovo.';
    }
    if (!error.response) {
      return 'Nema veze sa serverom. Proverite internet konekciju.';
    }
    return `Greška servera (${error.response.status})`;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}
