import axios, { AxiosInstance, AxiosError, InternalAxiosRequestConfig } from "axios";
import { useAuthStore } from "@/stores/authStore";

// cloud-api runs on port 3000 with a global "/api/v1" prefix (see
// apps/cloud-api/src/main.ts) — not a separate service on 3001.
const baseURL =
  import.meta.env.VITE_API_BASE_URL || "http://localhost:3000/api/v1";
const timeout = Number(import.meta.env.VITE_API_TIMEOUT) || 10000;

const client: AxiosInstance = axios.create({
  baseURL,
  timeout,
  headers: {
    "Content-Type": "application/json",
  },
});

// Request interceptor - attach auth token
client.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = useAuthStore.getState().token;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Response interceptor - handle auth errors
client.interceptors.response.use(
  (response) => response,
  (error: AxiosError) => {
    if (error.response?.status === 401) {
      // Token expired or invalid - clear auth state
      useAuthStore.getState().clearToken();
      // Redirect to login
      if (window.location.pathname !== "/login") {
        window.location.href = "/login";
      }
    }
    return Promise.reject(error);
  }
);

export const api = {
  get: <T>(url: string, config?: Parameters<AxiosInstance["get"]>[1]) =>
    client.get<T>(url, config).then((r) => r.data),
  post: <T>(
    url: string,
    data?: unknown,
    config?: Parameters<AxiosInstance["post"]>[2]
  ) => client.post<T>(url, data, config).then((r) => r.data),
  put: <T>(
    url: string,
    data?: unknown,
    config?: Parameters<AxiosInstance["put"]>[2]
  ) => client.put<T>(url, data, config).then((r) => r.data),
  patch: <T>(
    url: string,
    data?: unknown,
    config?: Parameters<AxiosInstance["patch"]>[2]
  ) => client.patch<T>(url, data, config).then((r) => r.data),
  delete: <T>(url: string, config?: Parameters<AxiosInstance["delete"]>[1]) =>
    client.delete<T>(url, config).then((r) => r.data),
};

export default client;
