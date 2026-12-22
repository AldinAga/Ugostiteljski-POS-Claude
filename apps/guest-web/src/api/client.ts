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
/**
 * Build-time VITE_API_BASE_URL (e.g. https://api-pos.ald1n.com) makes the app call the API
 * cross-origin; unset keeps the same-origin '/api/backend' proxy used in dev. The API must
 * then allow this origin via CORS (Bearer token, no cookies, so no credentials mode).
 */
export function resolveApiBase(raw: string | undefined): string {
  const base = raw?.trim().replace(/\/+$/, '');
  return base ? `${base}/api/v1` : '/api/backend';
}

export const API_BASE = resolveApiBase(import.meta.env.VITE_API_BASE_URL);

class ApiClient {
  private instance = axios.create({
    baseURL: API_BASE,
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
