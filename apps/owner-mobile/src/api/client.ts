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

// Web storage polyfill - use a safe approach that works in all environments
const webStorage = {
  getItem: (key: string): string | null => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch {}
    return null;
  },
};

interface ApiRequestConfig extends AxiosRequestConfig {
  params?: Record<string, unknown>;
}

type TokenGetter = () => Promise<AuthTokens | null>;
type OnAuthFailure = () => void;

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
        // cloud-api's global TenancyGuard runs BEFORE the JWT guard and rejects
        // any request with 403 "Tenant context required" unless a tenant is
        // resolvable from the x-tenant-id header, a tenantId query/body param,
        // or a route param — there is NO middleware that derives it from the
        // bearer token (apps/cloud-api/src/common/guards/tenancy.guard.ts, and
        // app.module.ts registers no tenant middleware). apps/pos-web already
        // solves this exactly this way (apps/pos-web/src/api/client.ts).
        // Without this header every authenticated call from this app 403s.
        if (config.tenant.defaultTenantId && !requestConfig.headers['x-tenant-id']) {
          requestConfig.headers['x-tenant-id'] = config.tenant.defaultTenantId;
        }

        try {
          const tokens = await this.readStoredTokens();
          if (tokens?.accessToken) {
            requestConfig.headers.Authorization = `Bearer ${tokens.accessToken}`;
          }
        } catch (error) {
          console.error('Error attaching token in interceptor:', error);
        }
        return requestConfig;
      },
      (error: unknown) => Promise.reject(error)
    );

    this.instance.interceptors.response.use(
      (response) => response,
      async (error: unknown) => {
        const axiosError = error as { config?: ApiRequestConfig; response?: { status: number } };

        // A 401 ends the session. There is no silent-refresh path: cloud-api
        // exposes no POST /auth/refresh and returns no refresh token from
        // POST /auth/login, so the previous retry-with-refreshed-token branch
        // could only ever hit a nonexistent route and fail. The user is sent
        // back to the login screen instead.
        if (axiosError.response?.status === 401) {
          this.onAuthFailure?.();
        }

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
