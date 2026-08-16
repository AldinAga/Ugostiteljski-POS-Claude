import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

export class ApiError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public response?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch(path: string, options: RequestInit = {}) {
  const cookieStore = cookies();
  const token = cookieStore.get('auth-token');

  const headers = new Headers(options.headers);

  if (token) {
    headers.set('Authorization', `Bearer ${token.value}`);
  }

  headers.set('Content-Type', 'application/json');

  const response = await fetch(`${process.env.NEXT_PUBLIC_API_URL}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (response.status === 401) {
    redirect('/login');
  }

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new ApiError(
      error.message || 'API request failed',
      response.status,
      error,
    );
  }

  return response.json();
}

export const apiClient = {
  get: (path: string) => apiFetch(path),
  post: (path: string, data: unknown) =>
    apiFetch(path, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  put: (path: string, data: unknown) =>
    apiFetch(path, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  patch: (path: string, data: unknown) =>
    apiFetch(path, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (path: string) => apiFetch(path, { method: 'DELETE' }),
};