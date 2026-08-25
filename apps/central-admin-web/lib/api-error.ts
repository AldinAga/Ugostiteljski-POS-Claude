/**
 * Failure taxonomy for the central-admin API.
 *
 * The whole point of this module is that "prazan rezultat" (genuinely no rows) and
 * "nismo uspjeli dohvatiti podatke" are different facts, and that not every failure
 * is worth retrying. An operator looking at an empty table must be able to tell
 * which of the two they are looking at, and — when it IS a failure — whether waiting
 * or retrying can possibly help:
 *
 *   - `auth`          401/403. The session is the problem. Retrying the same request
 *                     with the same (missing/expired/unprivileged) token cannot help;
 *                     the operator has to sign in again.
 *   - `unimplemented` 404. The route does not exist server-side. Waiting will never
 *                     help — this is a missing feature, not an outage.
 *   - `server`        5xx (and any other non-2xx). The backend is unhappy but the
 *                     request itself was well-formed; a retry may succeed.
 *   - `network`       No HTTP response at all (DNS, connection refused, CORS, offline).
 *                     A retry may succeed.
 */

export type ApiFailureKind = 'auth' | 'unimplemented' | 'server' | 'network';

/**
 * Thrown by `CentralApiClient` instead of a bare `Error`, so callers keep the HTTP
 * status. The old code did `throw new Error(body.message)` and dropped the status on
 * the floor, which made every failure look identical to the UI — that is precisely
 * how "we could not reach the API" ended up rendering as "no tenants exist".
 */
export class ApiError extends Error {
  readonly status: number | null;
  readonly endpoint: string;

  constructor(message: string, status: number | null, endpoint: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.endpoint = endpoint;
  }

  /** No HTTP response came back at all (fetch itself rejected). */
  static network(endpoint: string, cause?: unknown): ApiError {
    const detail = cause instanceof Error ? cause.message : 'network error';
    return new ApiError(detail, null, endpoint);
  }
}

export interface ApiFailure {
  kind: ApiFailureKind;
  /** Short headline, Serbian, safe to render as the error state's title. */
  title: string;
  /** One sentence of detail that names what actually happened. */
  detail: string;
  /** True only when trying the exact same request again could plausibly succeed. */
  retryable: boolean;
  /** True when the operator needs to re-authenticate. */
  requiresLogin: boolean;
  status: number | null;
  endpoint: string | null;
}

function endpointSuffix(endpoint: string | null): string {
  return endpoint ? ` (${endpoint})` : '';
}

export function classifyApiFailure(error: unknown): ApiFailure {
  const apiError = error instanceof ApiError ? error : null;
  const status = apiError?.status ?? null;
  const endpoint = apiError?.endpoint ?? null;

  if (status === 401 || status === 403) {
    return {
      kind: 'auth',
      title: 'Sesija je istekla ili nemate ovlaštenje',
      detail:
        `Server je odbio zahtjev${endpointSuffix(endpoint)} sa HTTP ${status}. ` +
        'Ovo nije prazan rezultat — prijavite se ponovo kako biste vidjeli stvarne podatke.',
      retryable: false,
      requiresLogin: true,
      status,
      endpoint,
    };
  }

  if (status === 404) {
    return {
      kind: 'unimplemented',
      title: 'Ovaj pregled nema backend endpoint',
      detail:
        `Server je vratio HTTP 404 za${endpointSuffix(endpoint) || ' traženu rutu'}. ` +
        'Ruta nije implementirana — ponovni pokušaj ili čekanje neće pomoći.',
      retryable: false,
      requiresLogin: false,
      status,
      endpoint,
    };
  }

  if (status !== null) {
    return {
      kind: 'server',
      title: 'Greška na serveru pri učitavanju podataka',
      detail:
        `Server je vratio HTTP ${status}${endpointSuffix(endpoint)}. ` +
        'Ovo NIJE prazan rezultat — podaci nisu učitani i prikaz ispod je nepotpun.',
      retryable: true,
      requiresLogin: false,
      status,
      endpoint,
    };
  }

  return {
    kind: 'network',
    title: 'Server nije dostupan',
    detail:
      `Nije moguće uspostaviti vezu sa API-jem${endpointSuffix(endpoint)}. ` +
      'Ovo NIJE prazan rezultat — podaci nisu učitani.',
    retryable: true,
    requiresLogin: false,
    status: null,
    endpoint,
  };
}
