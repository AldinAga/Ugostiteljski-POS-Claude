import axios, { AxiosError, AxiosInstance, AxiosRequestConfig } from 'axios';
import { config as appConfig } from '@/utils/config';

/**
 * Client for Site Gateway (local, per-location — printing and fiscalization).
 * No auth token / 401-redirect logic here: unlike cloud-api, the gateway's
 * /fiscal/invoices route requires no auth header (see
 * apps/site-gateway/src/core/gateway.ts — only a hard-lock onRequest hook
 * runs before business routes, no auth middleware).
 */
class GatewayClient {
  private instance: AxiosInstance;

  constructor() {
    this.instance = axios.create({
      baseURL: appConfig.gateway.baseUrl,
      timeout: appConfig.gateway.timeout,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    this.setupInterceptors();
  }

  private setupInterceptors() {
    this.instance.interceptors.response.use(
      (response) => response,
      (error: AxiosError) => Promise.reject(error)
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

export const gatewayClient = new GatewayClient();
