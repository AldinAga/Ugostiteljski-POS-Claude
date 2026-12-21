import axios, {
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios';
import { STORAGE_KEYS } from '../constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { AuthTokens } from '../types';
import { config } from '../utils/config';
import { withAuthHeaders } from './authHeaders';
import { licenceLockCode, setLicenceLock } from '../licence/licenceLock';
import { sessionEpoch } from '../utils/sessionReset';

// Web storage polyfill - use a safe approach that works in all environments
const webStorage = {
  getItem: (key: string): string | null => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch {
      /* ignore */
    }
    return null;
  },
};

interface ApiRequestConfig extends AxiosRequestConfig {
  params?: Record<string, unknown>;
}

type TokenGetter = () => Promise<AuthTokens | null>;
type OnAuthFailure = () => void;

/**
 * Response-error policy. Only a 401 ends the session. A licence refusal (402, or 403 with a
 * licence code) is recorded for the banner and rejected like any error: it neither signs out nor
 * touches the snapshot cache, so already-loaded reports stay readable.
 */
export function handleResponseError(error: unknown, onAuthFailure: OnAuthFailure | null): void {
  const err = error as {
    response?: { status?: number };
    config?: { sessionEpoch?: number };
  } | null;
  const status = err?.response?.status;
  const lock = licenceLockCode(error);
  // A refusal to a request sent before the last sign-out belongs to the old session.
  const sent = err?.config?.sessionEpoch;
  if (lock && (sent === undefined || sent === sessionEpoch())) setLicenceLock(lock);
  if (status === 401) {
    setLicenceLock(null);
    onAuthFailure?.();
  }
}

/** Remembers which session a request was sent in, so a late answer can be recognised as stale. */
export function stampSessionEpoch<T extends object>(
  requestConfig: T
): T & { sessionEpoch: number } {
  return Object.assign(requestConfig, { sessionEpoch: sessionEpoch() });
}

/** A business route answered, so the licence is not locking this tenant (/auth is exempt from the guard). */
export function handleResponseSuccess(response: { config?: { url?: string } }): void {
  if (!String(response.config?.url ?? '').startsWith('/auth')) setLicenceLock(null);
}

class ApiClient {
  private instance: AxiosInstance;
  private getTokens: TokenGetter | null = null;
  private onAuthFailure: OnAuthFailure | null = null;

  constructor() {
    this.instance = axios.create({
      baseURL: config.api.baseUrl,
      timeout: config.api.timeout,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });

    this.initializeInterceptors();
  }

  /**
   * Wire auth helpers from AuthContext so interceptors can attach the token
   * and react to auth failures.
   *
   * NOTE: there is deliberately no token-refresh hook. cloud-api has no
   * POST /auth/refresh route and issues no refresh token, so a 401 is
   * terminal for the current session — see src/api/authApi.ts.
   */
  public configureAuth(opts: { getTokens: TokenGetter; onAuthFailure: OnAuthFailure }) {
    this.getTokens = opts.getTokens;
    this.onAuthFailure = opts.onAuthFailure;
  }

  private async readStoredTokens(): Promise<AuthTokens | null> {
    if (this.getTokens) {
      return this.getTokens();
    }
    try {
      let raw: string | null = null;
      if (Platform.OS === 'web') {
        raw = webStorage.getItem(STORAGE_KEYS.AUTH_TOKENS);
      } else {
        raw = await SecureStore.getItemAsync(STORAGE_KEYS.AUTH_TOKENS);
      }
      if (!raw) return null;
      return JSON.parse(raw) as AuthTokens;
    } catch {
      return null;
    }
  }

  private initializeInterceptors() {
    this.instance.interceptors.request.use(
      async (requestConfig: InternalAxiosRequestConfig) => {
        stampSessionEpoch(requestConfig);
        try {
          const tokens = await this.readStoredTokens();
          return withAuthHeaders(requestConfig, tokens);
        } catch (error) {
          console.error('Error attaching token in interceptor:', error);
        }
        return requestConfig;
      },
      (error: unknown) => Promise.reject(error)
    );

    this.instance.interceptors.response.use(
      (response) => {
        handleResponseSuccess(response);
        return response;
      },
      async (error: unknown) => {
        // A 401 ends the session. There is no silent-refresh path: cloud-api
        // exposes no POST /auth/refresh and returns no refresh token from
        // POST /auth/login, so the previous retry-with-refreshed-token branch
        // could only ever hit a nonexistent route and fail. The user is sent
        // back to the login screen instead.
        handleResponseError(error, this.onAuthFailure);

        return Promise.reject(error);
      }
    );
  }

  public async get<T>(url: string, config?: ApiRequestConfig): Promise<T> {
    const response: AxiosResponse<T> = await this.instance.get(url, config);
    return response.data;
  }

  public async post<T>(url: string, data?: unknown, config?: ApiRequestConfig): Promise<T> {
    const response: AxiosResponse<T> = await this.instance.post(url, data, config);
    return response.data;
  }

  public async put<T>(url: string, data?: unknown, config?: ApiRequestConfig): Promise<T> {
    const response: AxiosResponse<T> = await this.instance.put(url, data, config);
    return response.data;
  }

  public async patch<T>(url: string, data?: unknown, config?: ApiRequestConfig): Promise<T> {
    const response: AxiosResponse<T> = await this.instance.patch(url, data, config);
    return response.data;
  }

  public async delete<T>(url: string, config?: ApiRequestConfig): Promise<T> {
    const response: AxiosResponse<T> = await this.instance.delete(url, config);
    return response.data;
  }
}

export const apiClient = new ApiClient();
export type { ApiRequestConfig };
