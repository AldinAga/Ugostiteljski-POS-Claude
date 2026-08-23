import { useCallback } from 'react';
import { apiClient, ApiRequestConfig } from '../api/client';

interface UseApiResult<T> {
  get: (url: string, config?: ApiRequestConfig) => Promise<T>;
  post: (url: string, data?: unknown, config?: ApiRequestConfig) => Promise<T>;
  put: (url: string, data?: unknown, config?: ApiRequestConfig) => Promise<T>;
  patch: (url: string, data?: unknown, config?: ApiRequestConfig) => Promise<T>;
  del: (url: string, config?: ApiRequestConfig) => Promise<T>;
}

/**
 * Hook that provides a typed wrapper around the API client.
 */
export function useApi<T = unknown>(): UseApiResult<T> {
  const get = useCallback((url: string, config?: ApiRequestConfig) => {
    return apiClient.get<T>(url, config);
  }, []);

  const post = useCallback((url: string, data?: unknown, config?: ApiRequestConfig) => {
    return apiClient.post<T>(url, data, config);
  }, []);

  const put = useCallback((url: string, data?: unknown, config?: ApiRequestConfig) => {
    return apiClient.put<T>(url, data, config);
  }, []);

  const patch = useCallback((url: string, data?: unknown, config?: ApiRequestConfig) => {
    return apiClient.patch<T>(url, data, config);
  }, []);

  const del = useCallback((url: string, config?: ApiRequestConfig) => {
    return apiClient.delete<T>(url, config);
  }, []);

  return { get, post, put, patch, del };
}
