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
      throw new Error(error.message || `HTTP ${response.status}`);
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
