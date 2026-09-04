import type { InternalAxiosRequestConfig } from 'axios';
import type { AuthTokens } from '../types';

/**
 * Attach only the Bearer credential for an authenticated owner-mobile call.
 * cloud-api derives tenant identity from the verified token; sending the
 * build-time default tenant would be wrong after a tenant-override login.
 */
export function withAuthHeaders<T extends InternalAxiosRequestConfig>(
  requestConfig: T,
  tokens: AuthTokens | null
): T {
  if (tokens?.accessToken) {
    requestConfig.headers.Authorization = `Bearer ${tokens.accessToken}`;
  }
  return requestConfig;
}
