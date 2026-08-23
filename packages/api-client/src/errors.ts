/**
 * API client error taxonomy.
 */
import type { ApiErrorBody } from './types';

/**
 * Base class for all API client errors.
 */
export class ApiClientError extends Error {
  public readonly statusCode?: number;
  public readonly code?: string;
  public readonly details?: unknown;
  public readonly correlationId?: string;

  constructor(
    message: string,
    options?: {
      statusCode?: number;
      code?: string;
      details?: unknown;
      correlationId?: string;
      cause?: Error;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = 'ApiClientError';
    this.statusCode = options?.statusCode;
    this.code = options?.code;
    this.details = options?.details;
    this.correlationId = options?.correlationId;
  }

  static fromResponse(
    body: ApiErrorBody,
    statusCode: number,
    correlationId?: string
  ): ApiClientError {
    return new ApiClientError(body.message ?? 'API request failed', {
      statusCode,
      code: body.code,
      details: body.details,
      correlationId,
    });
  }
}

/**
 * Thrown when the server returns a 401 Unauthorized.
 */
export class UnauthorizedError extends ApiClientError {
  constructor(message = 'Unauthorized', correlationId?: string) {
    super(message, { statusCode: 401, code: 'UNAUTHORIZED', correlationId });
    this.name = 'UnauthorizedError';
  }
}

/**
 * Thrown when the server returns a 403 Forbidden.
 */
export class ForbiddenError extends ApiClientError {
  constructor(message = 'Forbidden', correlationId?: string) {
    super(message, { statusCode: 403, code: 'FORBIDDEN', correlationId });
    this.name = 'ForbiddenError';
  }
}

/**
 * Thrown when the server returns a 404 Not Found.
 */
export class NotFoundError extends ApiClientError {
  constructor(message = 'Not found', correlationId?: string) {
    super(message, { statusCode: 404, code: 'NOT_FOUND', correlationId });
    this.name = 'NotFoundError';
  }
}

/**
 * Thrown when the server returns a 4xx validation error.
 */
export class ValidationError extends ApiClientError {
  constructor(message: string, details?: unknown, correlationId?: string) {
    super(message, { statusCode: 400, code: 'VALIDATION_ERROR', details, correlationId });
    this.name = 'ValidationError';
  }
}

/**
 * Thrown when the server returns a 5xx error.
 */
export class ServerError extends ApiClientError {
  constructor(message = 'Server error', statusCode = 500, correlationId?: string) {
    super(message, { statusCode, code: 'SERVER_ERROR', correlationId });
    this.name = 'ServerError';
  }
}

/**
 * Thrown when a request times out.
 */
export class TimeoutError extends ApiClientError {
  constructor(message = 'Request timed out', correlationId?: string) {
    super(message, { statusCode: 408, code: 'TIMEOUT', correlationId });
    this.name = 'TimeoutError';
  }
}

/**
 * Thrown when a request is aborted (e.g., via AbortController).
 */
export class AbortError extends ApiClientError {
  constructor(message = 'Request aborted', correlationId?: string) {
    super(message, { code: 'ABORTED', correlationId });
    this.name = 'AbortError';
  }
}

/**
 * Thrown when the network is unreachable or the request fails before reaching the server.
 */
export class NetworkError extends ApiClientError {
  constructor(message = 'Network error', cause?: Error) {
    super(message, { code: 'NETWORK_ERROR', cause });
    this.name = 'NetworkError';
  }
}

/**
 * Thrown when token refresh fails.
 */
export class TokenRefreshError extends ApiClientError {
  constructor(message = 'Token refresh failed', cause?: Error) {
    super(message, { code: 'TOKEN_REFRESH_FAILED', cause });
    this.name = 'TokenRefreshError';
  }
}
