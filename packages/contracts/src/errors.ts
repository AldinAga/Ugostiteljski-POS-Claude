/**
 * Error Envelope - Standardized error response format
 *
 * Provides consistent error handling across all services and APIs.
 */

/**
 * Every error code the system may put on the wire.
 *
 * This is a runtime array, and `ErrorCode` is derived from it, rather than the
 * other way round. A bare `type ErrorCode = 'A' | 'B'` union is erased at
 * compile time, so nothing downstream - and no contract test - can enumerate
 * it: a consumer cannot check whether a code it received is one it knows, and
 * a dropped or renamed member is invisible until a front-end hits its
 * `default:` branch in production. Keeping the values at runtime makes the set
 * assertable (see errors.test.ts) and gives clients an allowlist.
 */
export const ERROR_CODES = [
  // Validation errors
  'VALIDATION_ERROR',
  'INVALID_INPUT',
  'MISSING_REQUIRED_FIELD',
  'INVALID_FORMAT',
  'VALUE_OUT_OF_RANGE',
  // Authentication/Authorization errors
  'UNAUTHORIZED',
  'FORBIDDEN',
  'INSUFFICIENT_PERMISSIONS',
  'TOKEN_EXPIRED',
  'TOKEN_INVALID',
  // Resource errors
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'CONFLICT',
  'RESOURCE_DELETED',
  // Business logic errors
  'BUSINESS_RULE_VIOLATION',
  'INVALID_STATE_TRANSITION',
  'INSUFFICIENT_FUNDS',
  'ORDER_ALREADY_PAID',
  'ORDER_ALREADY_CANCELLED',
  'TABLE_OCCUPIED',
  'PRODUCT_UNAVAILABLE',
  'SHIFT_ALREADY_CLOSED',
  // Rate limiting
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  // System errors
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
  'TIMEOUT',
  'CONNECTION_ERROR',
  'DATABASE_ERROR',
  'EXTERNAL_SERVICE_ERROR',
] as const;

/**
 * Standard error codes for the system
 */
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Error severity levels
 */
export type ErrorSeverity = 'low' | 'medium' | 'high' | 'critical';

/**
 * Error details - additional context about the error
 */
export interface ErrorDetail {
  readonly field?: string;
  readonly value?: unknown;
  readonly message: string;
  readonly code?: string;
}

/**
 * Standard error envelope
 */
export interface ErrorEnvelope {
  readonly success: false;
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly details?: readonly ErrorDetail[];
    readonly severity: ErrorSeverity;
    readonly retryable: boolean;
    readonly documentation_url?: string;
  };
  readonly request_id: string;
  readonly timestamp: string;
}

/**
 * Success envelope type for completeness
 */
export interface SuccessEnvelope<T> {
  readonly success: true;
  readonly data: T;
  readonly request_id: string;
  readonly timestamp: string;
}

/**
 * Combined response type
 */
export type ApiEnvelope<T> = SuccessEnvelope<T> | ErrorEnvelope;

/**
 * Creates an error envelope
 */
export function createError(
  code: ErrorCode,
  message: string,
  options?: {
    details?: readonly ErrorDetail[];
    severity?: ErrorSeverity;
    retryable?: boolean;
    documentation_url?: string;
    request_id?: string;
  }
): ErrorEnvelope {
  return Object.freeze({
    success: false,
    error: {
      code,
      message,
      details: options?.details,
      severity: options?.severity ?? inferSeverity(code),
      retryable: options?.retryable ?? isRetryable(code),
      documentation_url: options?.documentation_url,
    },
    request_id: options?.request_id ?? generateRequestId(),
    timestamp: new Date().toISOString(),
  });
}

/**
 * Creates a success envelope
 */
export function createSuccess<T>(data: T, requestId?: string): SuccessEnvelope<T> {
  return Object.freeze({
    success: true,
    data,
    request_id: requestId ?? generateRequestId(),
    timestamp: new Date().toISOString(),
  });
}

/**
 * Infers error severity from error code
 */
function inferSeverity(code: ErrorCode): ErrorSeverity {
  switch (code) {
    case 'VALIDATION_ERROR':
    case 'INVALID_INPUT':
    case 'MISSING_REQUIRED_FIELD':
    case 'INVALID_FORMAT':
    case 'VALUE_OUT_OF_RANGE':
    case 'NOT_FOUND':
    case 'ALREADY_EXISTS':
    case 'CONFLICT':
      return 'low';
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
    case 'INSUFFICIENT_PERMISSIONS':
    case 'TOKEN_EXPIRED':
    case 'TOKEN_INVALID':
    case 'BUSINESS_RULE_VIOLATION':
    case 'INVALID_STATE_TRANSITION':
    case 'RATE_LIMITED':
    case 'QUOTA_EXCEEDED':
      return 'medium';
    case 'INSUFFICIENT_FUNDS':
    case 'ORDER_ALREADY_PAID':
    case 'ORDER_ALREADY_CANCELLED':
    case 'TABLE_OCCUPIED':
    case 'PRODUCT_UNAVAILABLE':
    case 'SHIFT_ALREADY_CLOSED':
    case 'INTERNAL_ERROR':
    case 'SERVICE_UNAVAILABLE':
    case 'DATABASE_ERROR':
    case 'EXTERNAL_SERVICE_ERROR':
      return 'high';
    case 'CONNECTION_ERROR':
    case 'TIMEOUT':
    case 'RESOURCE_DELETED':
      return 'critical';
    default:
      return 'medium';
  }
}

/**
 * Determines if an error is retryable
 */
function isRetryable(code: ErrorCode): boolean {
  switch (code) {
    case 'SERVICE_UNAVAILABLE':
    case 'TIMEOUT':
    case 'CONNECTION_ERROR':
    case 'DATABASE_ERROR':
    case 'EXTERNAL_SERVICE_ERROR':
    case 'RATE_LIMITED':
      return true;
    default:
      return false;
  }
}

/**
 * Generates a unique request ID
 */
function generateRequestId(): string {
  return `req_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}
