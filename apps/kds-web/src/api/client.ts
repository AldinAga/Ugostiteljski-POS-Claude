import axios, { AxiosInstance, AxiosError, InternalAxiosRequestConfig } from 'axios';
import {
  bootstrapSession,
  COOKIE_CAPABLE_HEADER,
  CSRF_HEADER,
  getCsrfToken,
  notifyUnauthorized,
  PROXIED_API_BASE,
  deviceHeaders,
} from '@/utils/sessionAuth';
import { servedByGateway } from '@/utils/gatewayMode';
import {
  DEVICE_PENDING_MESSAGE,
  handleDeviceRejection,
  isDevicePendingBody,
  isDeviceRejectionBody,
} from '@/utils/deviceRejected';

// cloud-api runs on port 3000 with a global "/api/v1" prefix (see
// apps/cloud-api/src/main.ts) — not a separate service on 3001.
const baseURL = PROXIED_API_BASE;
const timeout = Number(import.meta.env.VITE_API_TIMEOUT) || 10000;

const client: AxiosInstance = axios.create({
  baseURL,
  timeout,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

const MUTATING_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const PUBLIC_MUTATIONS = new Set(['/auth/login', '/employees/verify-pin']);

/** Behind the gateway every request is the paired terminal's: its credential, no cookie, no CSRF. */
export function withDeviceHeaders<T extends InternalAxiosRequestConfig>(config: T): T {
  for (const [name, value] of Object.entries(deviceHeaders())) config.headers.set(name, value);
  return config;
}

export async function withSessionHeaders<T extends InternalAxiosRequestConfig>(
  config: T
): Promise<T> {
  if (servedByGateway()) return withDeviceHeaders(config);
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

client.interceptors.request.use(withSessionHeaders);

/** What a failed cloud call does to the screen's pairing; exported so it can be tested. */
export function handleApiError(error: AxiosError): void {
  if (servedByGateway()) {
    // By code, at any status (the gateway answers an unlinked screen with a 503). A plain 401 or
    // a 503 without a code is not a dead screen, so the credential stays and the caller sees
    // the error.
    if (isDeviceRejectionBody(error.response?.data)) handleDeviceRejection(error.response?.data);
    else if (isDevicePendingBody(error.response?.data)) {
      // Added offline and not linked yet: keep the credential, say why the call failed.
      error.message = DEVICE_PENDING_MESSAGE;
    }
    return;
  }
  if (error.response?.status === 401) {
    notifyUnauthorized();
    // Redirect to login
    if (window.location.pathname !== '/login') {
      window.location.href = '/login';
    }
  }
}

// Response interceptor - handle auth errors
client.interceptors.response.use(
  (response) => response,
  (error: AxiosError) => {
    handleApiError(error);
    return Promise.reject(error);
  }
);

export const api = {
  get: <T>(url: string, config?: Parameters<AxiosInstance['get']>[1]) =>
    client.get<T>(url, config).then((r) => r.data),
  post: <T>(url: string, data?: unknown, config?: Parameters<AxiosInstance['post']>[2]) =>
    client.post<T>(url, data, config).then((r) => r.data),
  put: <T>(url: string, data?: unknown, config?: Parameters<AxiosInstance['put']>[2]) =>
    client.put<T>(url, data, config).then((r) => r.data),
  patch: <T>(url: string, data?: unknown, config?: Parameters<AxiosInstance['patch']>[2]) =>
    client.patch<T>(url, data, config).then((r) => r.data),
  delete: <T>(url: string, config?: Parameters<AxiosInstance['delete']>[1]) =>
    client.delete<T>(url, config).then((r) => r.data),
};

export default client;
