/**
 * API client configuration.
 */
import type { AuthTokens, AuthTokensNullable } from './types';

export interface ApiClientConfig {
  /**
   * Base URL for all API requests (e.g., "https://api.example.com/v1").
   */
  baseUrl: string;

  /**
   * Request timeout in milliseconds. Default: 30000.
   */
  timeout?: number;

  /**
   * Number of retry attempts for transient failures. Default: 3.
   */
  maxRetries?: number;

  /**
   * Base delay between retries in milliseconds. Default: 1000.
   * Uses exponential backoff with jitter.
   */
  retryBaseDelay?: number;

  /**
   * HTTP status codes to retry. Default: [408, 429, 500, 502, 503, 504].
   */
  retryStatusCodes?: number[];

  /**
   * Function to get the current auth tokens.
   * Called before each request to inject the access token.
   */
  getTokens?: () => AuthTokensNullable | Promise<AuthTokensNullable>;

  /**
   * Function to refresh tokens when they expire.
   * Called automatically on 401 responses.
   */
  refreshToken?: () => Promise<AuthTokens>;

  /**
   * Called when token refresh fails and the user should be logged out.
   */
  onTokenRefreshFailed?: (error: Error) => void;

  /**
   * Called before each request. Useful for logging or adding custom headers.
   */
  onRequest?: (request: RequestInit & { url: string }) => void | Promise<void>;

  /**
   * Called after each response. Useful for logging.
   */
  onResponse?: (response: Response, duration: number) => void | Promise<void>;

  /**
   * Called when an error occurs. Useful for error tracking.
   */
  onError?: (error: Error) => void | Promise<void>;

  /**
   * Custom headers to include in all requests.
   */
  defaultHeaders?: Record<string, string>;

  /**
   * Whether to include credentials (cookies) in requests. Default: 'same-origin'.
   */
  credentials?: RequestCredentials;

  /**
   * Whether to generate and inject correlation IDs. Default: true.
   */
  correlationId?: boolean;
}

/**
 * Normalized configuration with defaults applied.
 */
export interface ResolvedApiClientConfig {
  baseUrl: string;
  timeout: number;
  maxRetries: number;
  retryBaseDelay: number;
  retryStatusCodes: number[];
  getTokens?: () => AuthTokensNullable | Promise<AuthTokensNullable>;
  refreshToken?: () => Promise<AuthTokens>;
  onTokenRefreshFailed?: (error: Error) => void;
  onRequest?: (request: RequestInit & { url: string }) => void | Promise<void>;
  onResponse?: (response: Response, duration: number) => void | Promise<void>;
  onError?: (error: Error) => void | Promise<void>;
  defaultHeaders: Record<string, string>;
  credentials: RequestCredentials;
  correlationId: boolean;
}

const DEFAULT_TIMEOUT = 30000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY = 1000;
const DEFAULT_RETRY_STATUS_CODES = [408, 429, 500, 502, 503, 504];

export function resolveConfig(config: ApiClientConfig): ResolvedApiClientConfig {
  return {
    baseUrl: config.baseUrl.replace(/\/+$/, ''),
    timeout: config.timeout ?? DEFAULT_TIMEOUT,
    maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
    retryBaseDelay: config.retryBaseDelay ?? DEFAULT_RETRY_BASE_DELAY,
    retryStatusCodes: config.retryStatusCodes ?? DEFAULT_RETRY_STATUS_CODES,
    getTokens: config.getTokens,
    refreshToken: config.refreshToken,
    onTokenRefreshFailed: config.onTokenRefreshFailed,
    onRequest: config.onRequest,
    onResponse: config.onResponse,
    onError: config.onError,
    defaultHeaders: config.defaultHeaders ?? {},
    credentials: config.credentials ?? 'same-origin',
    correlationId: config.correlationId ?? true,
  };
}

/**
 * Generate a v4 UUID for correlation IDs.
 */
export function generateCorrelationId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
