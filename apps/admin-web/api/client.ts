import { licenceErrorMessage } from '@/lib/licence';
import { assertWritable, notifyLicenceRefused } from '@/lib/licenceLock';
import {
  bootstrapSession,
  COOKIE_CAPABLE_HEADER,
  CSRF_HEADER,
  getCsrfToken,
  notifyUnauthorized,
  PROXIED_API_BASE,
} from '@/utils/sessionAuth';

class ApiClient {
  private baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl || PROXIED_API_BASE;
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      assertWritable(endpoint);
      await bootstrapSession();
    }

    const headers = new Headers(options.headers);
    headers.set('Content-Type', 'application/json');
    headers.set(COOKIE_CAPABLE_HEADER, '1');
    const csrfToken = getCsrfToken();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
      headers.set(CSRF_HEADER, csrfToken);
    }

    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      ...options,
      headers,
      credentials: 'include',
    });

    if (response.status === 401) notifyUnauthorized();

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'API Error' }));
      if (response.status === 402 && error.code === 'subscription_expired') notifyLicenceRefused();
      // The machine-readable `code` (when the server sends one) rides along so a screen can show
      // its own wording instead of the raw message.
      throw Object.assign(
        new Error(
          licenceErrorMessage(response.status, error.code) ||
            error.message ||
            `HTTP ${response.status}`
        ),
        {
          code: typeof error.code === 'string' ? error.code : undefined,
          status: response.status,
          // 409 tenant_choice_required lists the restaurants a login can continue in.
          tenants: Array.isArray(error.tenants) ? error.tenants : undefined,
        }
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  }

  get<T>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'GET' });
  }

  post<T>(endpoint: string, data: unknown) {
    return this.request<T>(endpoint, { method: 'POST', body: JSON.stringify(data) });
  }

  put<T>(endpoint: string, data: unknown) {
    return this.request<T>(endpoint, { method: 'PUT', body: JSON.stringify(data) });
  }

  patch<T>(endpoint: string, data: unknown) {
    return this.request<T>(endpoint, { method: 'PATCH', body: JSON.stringify(data) });
  }

  delete<T>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'DELETE' });
  }

  /** Multipart file upload (product/category photos, tenant logo, ...). Deliberately does
   *  NOT go through request()'s JSON path — no Content-Type is set here so the browser can
   *  add its own multipart boundary, and the body is FormData, not a JSON string. */
  async postFile<T>(endpoint: string, file: File): Promise<T> {
    assertWritable(endpoint);
    await bootstrapSession();
    const headers = new Headers();
    headers.set(COOKIE_CAPABLE_HEADER, '1');
    const csrfToken = getCsrfToken();
    if (csrfToken) headers.set(CSRF_HEADER, csrfToken);

    const body = new FormData();
    body.append('file', file);

    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers,
      body,
      credentials: 'include',
    });

    if (response.status === 401) notifyUnauthorized();
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'API Error' }));
      throw new Error(
        licenceErrorMessage(response.status, error.code) ||
          error.message ||
          `HTTP ${response.status}`
      );
    }
    return response.json();
  }

  async getBlob(endpoint: string): Promise<Blob> {
    await bootstrapSession();
    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'GET',
      credentials: 'include',
      headers: { [COOKIE_CAPABLE_HEADER]: '1' },
    });
    if (response.status === 401) notifyUnauthorized();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  }
}

export const apiClient = new ApiClient();
export default apiClient;
