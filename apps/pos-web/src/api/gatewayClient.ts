import axios, {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';
import { config as appConfig } from '@/utils/config';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { readEmployeeAssertion } from '@/utils/employeeAssertion';
import {
  DEVICE_CREDENTIAL_HEADER,
  DEVICE_ID_HEADER,
  PAIRING_ROUTE,
  handleGatewayUnauthorized,
  isDeviceRejectionBody,
} from '@/utils/deviceRejected';

// Re-exported: this is where the rest of the app (and its tests) has always found them.
export {
  DEVICE_CREDENTIAL_HEADER,
  DEVICE_ID_HEADER,
  PAIRING_ROUTE,
  handleGatewayUnauthorized,
  isDeviceRejectionBody,
};

/**
 * Client for Site Gateway (local, per-location — orders, payments, printing and fiscalization).
 *
 * EVERY gateway route now requires device authentication. apps/site-gateway/src/core/device-auth.ts
 * installs a default-deny root `onRequest` hook: a request without a valid
 * `X-Device-ID` + `X-Device-Credential` pair is refused with 401 `DEVICE_UNAUTHORIZED` before it
 * reaches any handler. The only exemptions are the health/metrics probes and
 * `POST /api/pairing/verify` (a not-yet-paired terminal holds no credential by definition).
 *
 * (An earlier version of this comment claimed the gateway's /fiscal/invoices route "requires no
 * auth header". That was true of the gateway as it stood then and is now false; leaving it would
 * have been an invitation to remove the headers below.)
 */

/** Must match EMPLOYEE_ASSERTION_HEADER on the gateway (core/employee-assertion.ts). */
export const EMPLOYEE_ASSERTION_HEADER = 'X-Employee-Assertion';

/**
 * The one gateway path a terminal calls WITHOUT a credential — redeeming its pairing code.
 * Sending a stale credential here would be harmless (the route is exempt, the hook never looks)
 * but pointless, and it would muddy the invariant that this path is the unauthenticated one.
 */
export const PAIRING_VERIFY_PATH = '/api/pairing/verify';
/** Redeems the 8-character code the cloud issues (gateway origin only); equally credential-free. */
export const PAIRING_REDEEM_PATH = '/api/pairing/redeem';
/** A till on the gateway's NEW address proves itself with its locator token (utils/adopt.ts). */
export const PAIRING_ADOPT_PATH = '/api/pairing/adopt';

/**
 * The gateway routes that act for the EMPLOYEE, not only the till: payment and item voids, and a
 * manager approving a waiting device (GET /api/pairing/requests and
 * POST /api/pairing/requests/:id/approve-local). A new device's own request and poll are not
 * among them: nobody is logged in on it.
 */
function needsEmployeeAssertion(url: string | undefined): boolean {
  const path = ((url ?? '').split('?')[0] ?? '').replace(/^https?:\/\/[^/]+/, '');
  return (
    /^\/?orders\/[^/]+\/(payments|items)\/[^/]+\/void$/.test(path) ||
    /^\/?api\/pairing\/requests(\/[^/]+\/approve-local)?$/.test(path)
  );
}

function isPairingRequest(url: string | undefined): boolean {
  const path = url ?? '';
  return (
    path.includes(PAIRING_VERIFY_PATH) ||
    path.includes(PAIRING_REDEEM_PATH) ||
    path.includes(PAIRING_ADOPT_PATH)
  );
}

/**
 * Attaches the device headers when the terminal is paired. Exported for unit testing — the
 * interception wiring below is a one-liner precisely so the logic worth testing is out here.
 *
 * When there is no credential the request goes out bare and the gateway answers 401, which
 * lands in `handleGatewayUnauthorized` and sends the cashier to the pairing screen. That is
 * deliberately not short-circuited client-side: a terminal that thinks it is unpaired and a
 * gateway that refuses it should converge on the same screen by the same path.
 */
export function withDeviceAuthHeaders<T extends InternalAxiosRequestConfig>(requestConfig: T): T {
  if (isPairingRequest(requestConfig.url)) return requestConfig;

  const stored = readDeviceCredential();
  if (stored) {
    requestConfig.headers.set(DEVICE_ID_HEADER, stored.deviceId);
    requestConfig.headers.set(DEVICE_CREDENTIAL_HEADER, stored.credential);
  }
  // The device says which till; this says which employee. Only a few routes need it, and it is a
  // bearer statement, so it is not sprayed across every gateway request.
  const assertion = needsEmployeeAssertion(requestConfig.url) ? readEmployeeAssertion() : null;
  if (assertion) {
    requestConfig.headers.set(EMPLOYEE_ASSERTION_HEADER, assertion);
  }
  return requestConfig;
}

/** True for the gateway's uniform device-auth rejection. */
export function isDeviceUnauthorized(error: AxiosError): boolean {
  return error.response?.status === 401 && !isPairingRequest(error.config?.url);
}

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
    this.instance.interceptors.request.use(withDeviceAuthHeaders, (error) => Promise.reject(error));

    this.instance.interceptors.response.use(
      (response) => response,
      (error: AxiosError) => {
        if (isDeviceUnauthorized(error)) {
          handleGatewayUnauthorized();
        }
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

export const gatewayClient = new GatewayClient();
