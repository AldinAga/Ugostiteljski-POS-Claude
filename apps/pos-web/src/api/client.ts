import axios, {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';
import { config as appConfig } from '@/utils/config';
import { getActiveTenantId } from '@/utils/tenant';
import {
  bootstrapSession,
  COOKIE_CAPABLE_HEADER,
  CSRF_HEADER,
  getCsrfToken,
  notifyUnauthorized,
} from '@/utils/sessionAuth';

const MUTATING_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const PUBLIC_MUTATIONS = new Set(['/auth/login', '/employees/verify-pin']);

export async function withSessionHeaders<T extends InternalAxiosRequestConfig>(
  config: T
): Promise<T> {
  config.headers.set(COOKIE_CAPABLE_HEADER, '1');
  const method = config.method?.toLowerCase() ?? 'get';
  const path = config.url?.split('?', 1)[0] ?? '';

  if (MUTATING_METHODS.has(method) && !PUBLIC_MUTATIONS.has(path)) {
    await bootstrapSession();
    const csrfToken = getCsrfToken();
    if (csrfToken) config.headers.set(CSRF_HEADER, csrfToken);
  }

  return config;
}

/** Sends the terminal's restaurant (see utils/tenant.ts) unless the caller already set one. */
export function withTenantHeader<T extends InternalAxiosRequestConfig>(config: T): T {
  const tenantId = getActiveTenantId();
  if (tenantId && !config.headers['x-tenant-id']) config.headers['x-tenant-id'] = tenantId;
  return config;
}

class ApiClient {
  private instance: AxiosInstance;

  constructor() {
    this.instance = axios.create({
      baseURL: appConfig.api.baseUrl,
      timeout: appConfig.api.timeout,
      withCredentials: true,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    this.setupInterceptors();
  }

  private setupInterceptors() {
    this.instance.interceptors.request.use(
      async (config) => {
        // The terminal's restaurant comes from its pairing (utils/tenant.ts). Individual calls
        // may still override via their own headers.
        return withSessionHeaders(withTenantHeader(config));
      },
      (error) => Promise.reject(error)
    );

    this.instance.interceptors.response.use(
      (response) => response,
      (error: AxiosError) => {
        if (error.response?.status === 401 && window.location.pathname !== '/login') {
          notifyUnauthorized();
          window.location.href = '/login';
        }
        return Promise.reject(error);
      }
    );
  }

  async get<T>(url: string, config?: AxiosRequestConfig) {
    const response = await this.instance.get<T>(url, config);
    return response.data;
  }

  async post<T>(url: string, data?: unknown, config?: AxiosRequestConfig) {
    const response = await this.instance.post<T>(url, data, config);
    return response.data;
  }

  async put<T>(url: string, data?: unknown, config?: AxiosRequestConfig) {
    const response = await this.instance.put<T>(url, data, config);
    return response.data;
  }

  async patch<T>(url: string, data?: unknown, config?: AxiosRequestConfig) {
    const response = await this.instance.patch<T>(url, data, config);
    return response.data;
  }

  async delete<T>(url: string, config?: AxiosRequestConfig) {
    const response = await this.instance.delete<T>(url, config);
    return response.data;
  }
}

export const apiClient = new ApiClient();
