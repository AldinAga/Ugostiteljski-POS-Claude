/**
 * Core HTTP client built on top of the fetch API.
 *
 * Features:
 *  - Base URL resolution
 *  - Timeout support (AbortController)
 *  - Retry logic (exponential backoff + jitter) for transient status codes
 *  - Correlation ID injection (X-Correlation-Id header)
 *  - Request/response interceptors (as hooks passed into `createApiClient`)
 *  - Auth token injection + automatic token refresh on 401
 */
import { resolveConfig, generateCorrelationId } from './config';
import type { ApiClientConfig, ResolvedApiClientConfig } from './config';
import {
  ApiClientError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  ServerError,
  TimeoutError,
  AbortError,
  NetworkError,
  TokenRefreshError,
} from './errors';
import type { AuthTokens } from './types';

export interface RequestConfig {
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  query?: Record<string, string | number | boolean | null | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeout?: number;
  retries?: number;
  credentials?: RequestCredentials;
}

/** Interceptor: transform the outgoing request before it is sent. */
export type RequestInterceptor = (
  request: ResolvedRequest
) => ResolvedRequest | Promise<ResolvedRequest>;

/** Interceptor: transform the response (or error) after it returns. */
export type ResponseInterceptor = <T>(
  response: ApiResult<T>,
  request: ResolvedRequest
) => ApiResult<T> | Promise<ApiResult<T>>;

export interface ResolvedRequest {
  url: string;
  method: RequestConfig['method'];
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeout: number;
  retries: number;
  credentials: RequestCredentials;
  correlationId: string;
}

export type ApiResult<T> = { data: T } | { error: Error };

export interface ApiClient {
  request: <T>(config: RequestConfig) => Promise<T>;
  get: <T>(path: string, config?: Partial<RequestConfig>) => Promise<T>;
  post: <T>(path: string, body?: unknown, config?: Partial<RequestConfig>) => Promise<T>;
  put: <T>(path: string, body?: unknown, config?: Partial<RequestConfig>) => Promise<T>;
  patch: <T>(path: string, body?: unknown, config?: Partial<RequestConfig>) => Promise<T>;
  delete: <T>(path: string, config?: Partial<RequestConfig>) => Promise<T>;
}

function buildQuery(query?: RequestConfig['query']): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      (value as unknown[]).forEach((v) => params.append(key, String(v)));
    } else {
      params.append(key, String(value));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Compute exponential backoff with jitter for a given attempt (0-based). */
function backoffDelay(baseMs: number, attempt: number): number {
  const exp = Math.min(attempt, 6); // cap exponential growth
  const backoff = baseMs * 2 ** exp;
  return backoff * (0.5 + Math.random() * 0.5);
}

const DEFAULT_TIMEOUT_STATUS = 'timeout';

export function createApiClient(input: ApiClientConfig): ApiClient {
  const cfg: ResolvedApiClientConfig = resolveConfig(input);
  const requestInterceptors: RequestInterceptor[] = [];
  const responseInterceptors: ResponseInterceptor[] = [];

  let refreshing: Promise<AuthTokens> | null = null;

  /**
   * Ensure we have a valid access token, refreshing if necessary.
   * Uses a single-flight promise so concurrent requests share one refresh.
   */
  async function ensureToken(): Promise<AuthTokens> {
    if (!cfg.getTokens) return { accessToken: '', refreshToken: '' };

    const tokens = await cfg.getTokens();

    // No tokens: nothing to do.
    if (!tokens) return { accessToken: '', refreshToken: '' };

    // If the access token is still valid, use it as-is.
    if (
      tokens.accessTokenExpiresAt &&
      new Date(tokens.accessTokenExpiresAt).getTime() > Date.now() + 5000
    ) {
      return tokens;
    }

    // Access token expired/missing -> refresh.
    if (!cfg.refreshToken) {
      return tokens;
    }

    if (!refreshing) {
      refreshing = cfg
        .refreshToken()
        .then((newTokens) => newTokens)
        .finally(() => {
          refreshing = null;
        });
    }
    return refreshing;
  }

  function isRetryable(response: Response, config: ResolvedRequest): boolean {
    if (config.retries <= 0) return false;
    return cfg.retryStatusCodes.includes(response.status);
  }

  async function rawFetch(request: ResolvedRequest): Promise<Response> {
    // Build headers with auth token + correlation id.
    const headers = new Headers(request.headers);
    headers.set('X-Correlation-Id', request.correlationId);
    if (request.body !== undefined && request.body !== null && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const tokens = await ensureToken().catch(() => null);
    if (tokens?.accessToken) {
      headers.set('Authorization', `Bearer ${tokens.accessToken}`);
    }

    const init: RequestInit = {
      method: request.method,
      headers,
      credentials: request.credentials,
      signal: request.signal,
    };

    if (request.body !== undefined && request.body !== null) {
      init.body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
    }

    if (cfg.onRequest) {
      await cfg.onRequest({ url: request.url, ...init });
    }

    const start = Date.now();
    const controller = new AbortController();
    const timeoutMs = request.timeout;

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(DEFAULT_TIMEOUT_STATUS);
    }, timeoutMs);

    // If a caller-supplied signal exists, wire it to the internal controller.
    let externalSignalHandler: (() => void) | undefined;
    if (request.signal) {
      if (request.signal.aborted) {
        clearTimeout(timer);
        throw new AbortError('Request aborted', request.correlationId);
      }
      externalSignalHandler = () => controller.abort();
      request.signal.addEventListener('abort', externalSignalHandler, { once: true });
    }

    try {
      const response = await fetch(request.url, init);
      if (cfg.onResponse) {
        await cfg.onResponse(response, Date.now() - start);
      }
      return response;
    } catch (err) {
      if (timedOut) {
        throw new TimeoutError('Request timed out', request.correlationId);
      }
      const aborted = err instanceof DOMException && err.name === 'AbortError';
      if (aborted) {
        throw new AbortError('Request aborted', request.correlationId);
      }
      throw new NetworkError('Network error', err instanceof Error ? err : undefined);
    } finally {
      clearTimeout(timer);
      if (externalSignalHandler) {
        request.signal!.removeEventListener('abort', externalSignalHandler);
      }
    }
  }

  /** Parse the error body from a non-OK response. */
  async function errorFromResponse(
    response: Response,
    request: ResolvedRequest
  ): Promise<ApiClientError> {
    let code: string | undefined;
    let message: string | undefined;
    let details: unknown;
    try {
      const body = (await response.json()) as {
        code?: string;
        message?: string;
        details?: unknown;
      };
      code = body.code;
      message = body.message;
      details = body.details;
    } catch {
      // Ignore non-JSON error bodies.
    }

    const opts = {
      statusCode: response.status,
      code,
      details,
      correlationId: request.correlationId,
    };
    switch (response.status) {
      case 401:
        return new UnauthorizedError(message ?? 'Unauthorized', request.correlationId);
      case 403:
        return new ForbiddenError(message ?? 'Forbidden', request.correlationId);
      case 404:
        return new NotFoundError(message ?? 'Not found', request.correlationId);
      default:
        if (response.status >= 400 && response.status < 500) {
          return new ValidationError(message ?? 'Validation error', details, request.correlationId);
        }
        if (response.status >= 500) {
          return new ServerError(message ?? 'Server error', response.status, request.correlationId);
        }
        return new ApiClientError(message ?? 'Request failed', opts);
    }
  }

  /** Handle 401 by attempting a token refresh and retrying once. */
  async function fetchWithAuthAndRetry(request: ResolvedRequest): Promise<Response> {
    let response = await rawFetch(request);

    // Retry loop for transient status codes.
    for (let attempt = 0; attempt < request.retries && isRetryable(response, request); attempt++) {
      await sleep(backoffDelay(cfg.retryBaseDelay, attempt));
      response = await rawFetch(request);
    }

    // 401 -> attempt token refresh and single retry.
    if (response.status === 401 && cfg.refreshToken) {
      try {
        const refreshed = await ensureToken();
        if (refreshed.accessToken) {
          // Re-run once with the refreshed token (rawFetch reads getTokens again).
          response = await rawFetch(request);
        }
      } catch (err) {
        const refreshError = err instanceof Error ? err : new Error('Unknown token refresh error');
        if (cfg.onTokenRefreshFailed) {
          cfg.onTokenRefreshFailed(refreshError);
        }
        throw new TokenRefreshError('Token refresh failed', refreshError);
      }
    }

    return response;
  }

  async function execute<T>(config: RequestConfig): Promise<T> {
    const url = `${cfg.baseUrl}/${config.path.replace(/^\/+/, '')}${buildQuery(config.query)}`;

    let resolved: ResolvedRequest = {
      url,
      method: config.method,
      headers: { ...cfg.defaultHeaders, ...(config.headers ?? {}) },
      body: config.body,
      signal: config.signal,
      timeout: config.timeout ?? cfg.timeout,
      retries: config.retries ?? cfg.maxRetries,
      credentials: config.credentials ?? cfg.credentials,
      correlationId: cfg.correlationId ? generateCorrelationId() : '',
    };

    // Request interceptors.
    for (const interceptor of requestInterceptors) {
      resolved = await interceptor(resolved);
    }

    const response = await fetchWithAuthAndRetry(resolved);

    if (!response.ok) {
      const error = await errorFromResponse(response, resolved);
      if (cfg.onError) await cfg.onError(error);
      throw error;
    }

    // Response body handling.
    let data: unknown = undefined;
    const contentType = response.headers.get('content-type') ?? '';
    if (response.status === 204 || response.status === 205) {
      data = undefined;
    } else if (contentType.includes('application/json')) {
      data = await response.json();
    } else {
      data = await response.text();
    }

    let result: ApiResult<T> = { data: data as T };

    // Response interceptors.
    for (const interceptor of responseInterceptors) {
      result = await interceptor(result, resolved);
    }

    if ('error' in result) {
      if (cfg.onError) await cfg.onError(result.error);
      throw result.error;
    }

    return result.data;
  }

  return {
    request: execute,
    get: (path, c = {}) => execute({ ...c, path, method: 'GET' }),
    post: (path, body, c = {}) => execute({ ...c, path, method: 'POST', body }),
    put: (path, body, c = {}) => execute({ ...c, path, method: 'PUT', body }),
    patch: (path, body, c = {}) => execute({ ...c, path, method: 'PATCH', body }),
    delete: (path, c = {}) => execute({ ...c, path, method: 'DELETE' }),
  };
}

// Re-export interceptor types and helper errors used by downstream layers.
export type { ApiClientConfig };
