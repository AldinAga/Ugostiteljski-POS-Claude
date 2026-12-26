import axios, {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';
import { config as appConfig } from '@/utils/config';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { getActiveTenantId } from '@/utils/tenant';
import { readDeviceCredential } from '@/utils/deviceCredential';
import {
  DEVICE_CREDENTIAL_HEADER,
  DEVICE_ID_HEADER,
  handleDeviceRejection,
  isDevicePendingBody,
  isDeviceRejectionBody,
  DEVICE_PENDING_MESSAGE,
} from '@/utils/deviceRejected';
import { appPath, servedByGateway } from '@/utils/gatewayMode';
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

/**
 * Behind the gateway the cloud is reached through its /api/backend proxy, which authenticates the
 * TERMINAL on every call (the same headers as a gateway route) and adds the cloud-side identity
 * itself. Outside that mode the credential must never go to the cloud, so nothing is sent.
 */
export function withDeviceHeaders<T extends InternalAxiosRequestConfig>(config: T): T {
  if (!servedByGateway()) return config;
  const stored = readDeviceCredential();
  if (stored) {
    config.headers.set(DEVICE_ID_HEADER, stored.deviceId);
    config.headers.set(DEVICE_CREDENTIAL_HEADER, stored.credential);
  }
  return config;
}

/**
 * A 401 means one of two different things. A rejected DEVICE (revoked or unknown terminal) kills
 * the stored credential and sends the till to the code screen, because the cloud start page falls
 * back to this gateway on any failure and a revoked till must end on an honest screen. Any other
 * 401 is the staff session (or a PIN refusal) and only sends the cashier to the login screen; it
 * says nothing about the till, so the credential stays.
 */
export function handleApiError(error: AxiosError): void {
  // A locked licence (402) says nothing about the session or the till: remember it so the
  // screens can offer only what the lock still allows, and carry on to the checks below.
  useLicenceLockStore.getState().report(error);
  // By code, at any status: the gateway answers an unlinked till with a 503.
  if (servedByGateway() && isDeviceRejectionBody(error.response?.data)) {
    handleDeviceRejection(error.response?.data);
    return;
  }
  if (servedByGateway() && isDevicePendingBody(error.response?.data)) {
    // Keep the credential: the till is not dead, only not linked yet. The message is what the
    // caller shows when it surfaces the failure.
    error.message = DEVICE_PENDING_MESSAGE;
    return;
  }
  if (error.response?.status !== 401) return;
  if (window.location.pathname !== appPath('/login')) {
    notifyUnauthorized();
    window.location.href = appPath('/login');
  }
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
        return withSessionHeaders(withDeviceHeaders(withTenantHeader(config)));
      },
      (error) => Promise.reject(error)
    );

    this.instance.interceptors.response.use(
      (response) => response,
      (error: AxiosError) => {
        handleApiError(error);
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
