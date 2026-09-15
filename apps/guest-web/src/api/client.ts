import axios, { AxiosRequestConfig } from 'axios';
import { useSessionStore } from '@/stores/session';

/**
 * Talks directly to cloud-api's /api/v1 (via the same-origin dev proxy, see vite.config.ts) --
 * unlike pos-web/site-gateway's local-first split, a guest's own phone has its own internet
 * connection, so there's no offline-first case to design around here. Auth is a plain
 * `Authorization: Bearer` header carrying the guest session's scoped access token
 * (GuestService.redeemTableToken) -- no cookie, no CSRF dance: those exist in the other apps
 * specifically to make a proxied *employee* session cookie-capable, which doesn't apply to a
 * token this app holds in memory itself.
 */
class ApiClient {
  private instance = axios.create({
    baseURL: '/api/backend',
    timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 15000,
    headers: { 'Content-Type': 'application/json' },
  });

  constructor() {
    this.instance.interceptors.request.use((config) => {
      const token = useSessionStore.getState().session?.accessToken;
      if (token) config.headers.set('Authorization', `Bearer ${token}`);
      return config;
    });
  }

  async get<T>(url: string, config?: AxiosRequestConfig) {
    return (await this.instance.get<T>(url, config)).data;
  }

  async post<T>(url: string, data?: unknown, config?: AxiosRequestConfig) {
    return (await this.instance.post<T>(url, data, config)).data;
  }
}

export const apiClient = new ApiClient();
