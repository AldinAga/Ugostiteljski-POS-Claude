import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { STORAGE_KEYS } from '../constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { AuthTokens } from '../types';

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
  setItem: (key: string, value: string): void => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    } catch {}
  },
};

interface ApiRequestConfig extends AxiosRequestConfig {
  params?: Record<string, unknown>;
  _retry?: boolean;
}

type TokenGetter = () => Promise<AuthTokens | null>;
type TokenRefresher = () => Promise<AuthTokens | null>;
type OnAuthFailure = () => void;

class ApiClient {
  private instance: AxiosInstance;
  private getTokens: TokenGetter | null = null;
  private refreshTokens: TokenRefresher | null = null;
  private onAuthFailure: OnAuthFailure | null = null;
  private refreshingPromise: Promise<AuthTokens | null> | null = null;

  constructor() {
    this.instance = axios.create({
      baseURL: process.env.EXPO_PUBLIC_API_URL || process.env.API_URL || 'https://api.ugostiteljskipos.com',
      timeout: 30000,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });

    this.initializeInterceptors();
  }

  /**
   * Wire auth helpers from AuthContext so interceptors can attach/refresh tokens.
   */
  public configureAuth(opts: {
    getTokens: TokenGetter;
    refreshTokens: TokenRefresher;
    onAuthFailure: OnAuthFailure;
  }) {
    this.getTokens = opts.getTokens;
    this.refreshTokens = opts.refreshTokens;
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
      async (config: InternalAxiosRequestConfig) => {
        try {
          const tokens = await this.readStoredTokens();
          if (tokens?.accessToken) {
            config.headers.Authorization = `Bearer ${tokens.accessToken}`;
          }
        } catch (error) {
          console.error('Error attaching token in interceptor:', error);
        }
        return config;
      },
      (error: unknown) => Promise.reject(error)
    );

    this.instance.interceptors.response.use(
      (response) => response,
      async (error: unknown) => {
        const axiosError = error as { config?: ApiRequestConfig; response?: { status: number } };
        const originalRequest = axiosError.config;

        if (axiosError.response?.status === 401 && originalRequest && !originalRequest._retry) {
          originalRequest._retry = true;
          try {
            const newTokens = await this.handleTokenRefresh();
            if (newTokens?.accessToken) {
              originalRequest.headers = {
                ...originalRequest.headers,
                Authorization: `Bearer ${newTokens.accessToken}`,
              };
              return this.instance(originalRequest);
            }
            this.onAuthFailure?.();
          } catch (refreshError) {
            console.error('Token refresh failed:', refreshError);
            this.onAuthFailure?.();
          }
        }

        return Promise.reject(error);
      }
    );
  }

  private async handleTokenRefresh(): Promise<AuthTokens | null> {
    if (this.refreshingPromise) {
      return this.refreshingPromise;
    }

    this.refreshingPromise = (async () => {
      try {
        if (this.refreshTokens) {
          return await this.refreshTokens();
        }

        const tokens = await this.readStoredTokens();
        if (!tokens?.refreshToken) return null;

        const response = await axios.post(
          `${this.instance.defaults.baseURL}/auth/refresh`,
          { refreshToken: tokens.refreshToken },
          { timeout: 15000 }
        );

        const data = response.data as {
          accessToken: string;
          refreshToken?: string;
          expiresInSeconds?: number;
          accessTokenExpiresAt?: string;
        };

        const expiresAt = data.accessTokenExpiresAt
          ? new Date(data.accessTokenExpiresAt).getTime()
          : Date.now() + (data.expiresInSeconds ?? 3600) * 1000;

        const next: AuthTokens = {
          accessToken: data.accessToken,
          refreshToken: data.refreshToken ?? tokens.refreshToken,
          expiresAt,
        };

        // Persist refreshed tokens
        const raw = JSON.stringify(next);
        if (Platform.OS === 'web') {
          webStorage.setItem(STORAGE_KEYS.AUTH_TOKENS, raw);
        } else {
          await SecureStore.setItemAsync(STORAGE_KEYS.AUTH_TOKENS, raw);
        }

        return next;
      } catch {
        return null;
      } finally {
        this.refreshingPromise = null;
      }
    })();

    return this.refreshingPromise;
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