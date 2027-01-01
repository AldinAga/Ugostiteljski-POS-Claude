import axios, {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';
import { config as appConfig } from '@/utils/config';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { readEmployeeAssertion } from '@/utils/employeeAssertion';
import { readApprovalAssertion } from '@/utils/approvalAssertion';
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
 * reaches any handler. The only exemptions are the health/metrics probes and the pairing routes
 * a not-yet-paired terminal uses (asking to be approved, adopting a new gateway address).
 *
 * (An earlier version of this comment claimed the gateway's /fiscal/invoices route "requires no
 * auth header". That was true of the gateway as it stood then and is now false; leaving it would
 * have been an invitation to remove the headers below.)
 */

/** Must match EMPLOYEE_ASSERTION_HEADER on the gateway (core/employee-assertion.ts). */
export const EMPLOYEE_ASSERTION_HEADER = 'X-Employee-Assertion';

/** Must match APPROVAL_ASSERTION_HEADER on the gateway: a supervisor's approval of one storno. */
export const APPROVAL_ASSERTION_HEADER = 'X-Approval-Assertion';

/**
 * A till on the gateway's NEW address proves itself with its locator token (utils/adopt.ts). It
 * holds no credential on that origin, so none is attached: sending a stale one would be harmless
 * (the route is exempt) but would muddy the invariant that this path is the unauthenticated one.
 */
export const PAIRING_ADOPT_PATH = '/api/pairing/adopt';

/**
 * The gateway routes that act for the EMPLOYEE, not only the till: payment and item voids, and a
 * manager approving a waiting device (GET /api/pairing/requests and
 * POST /api/pairing/requests/:id/approve-local). A new device's own request and poll are not
 * among them: nobody is logged in on it.
 */
function needsEmployeeAssertion(url: string | undefined, method?: string): boolean {
  const path = ((url ?? '').split('?')[0] ?? '').replace(/^https?:\/\/[^/]+/, '');
  return (
    /^\/?orders\/[^/]+\/(payments|items)\/[^/]+\/void$/.test(path) ||
    // Till fiscal flows: storno and copy name the employee like a void does.
    /^\/?fiscal\/invoices\/[^/]+\/(refund|copy|resend)$/.test(path) ||
    // Switching the test mode: the owner's act, named by the signed assertion.
    /^\/?fiscal\/training-mode$/.test(path) ||
    /^\/?api\/pairing\/requests(\/[^/]+\/approve-local)?$/.test(path) ||
    // Writing the fiscal profile is a manager's act; READING it (every payment does) carries none.
    (/^\/?fiscal\/profiles$/.test(path) && (method ?? 'get').toLowerCase() === 'post')
  );
}

/**
 * The approval is for the storno and the resend of a given-up receipt only; it is a bearer token
 * and goes nowhere else.
 */
function needsApprovalAssertion(url: string | undefined): boolean {
  const path = ((url ?? '').split('?')[0] ?? '').replace(/^https?:\/\/[^/]+/, '');
  return /^\/?fiscal\/invoices\/[^/]+\/(refund|resend)$/.test(path);
}

function isPairingRequest(url: string | undefined): boolean {
  const path = url ?? '';
  return path.includes(PAIRING_ADOPT_PATH);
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
  const assertion = needsEmployeeAssertion(requestConfig.url, requestConfig.method)
    ? readEmployeeAssertion()
    : null;
  if (assertion) {
    requestConfig.headers.set(EMPLOYEE_ASSERTION_HEADER, assertion);
  }
  const approval = needsApprovalAssertion(requestConfig.url) ? readApprovalAssertion() : null;
  if (approval) {
    requestConfig.headers.set(APPROVAL_ASSERTION_HEADER, approval);
  }
  return requestConfig;
}

/** True for the gateway's uniform device-auth rejection. */
export function isDeviceUnauthorized(error: AxiosError): boolean {
  return error.response?.status === 401 && !isPairingRequest(error.config?.url);
}

/** What the response interceptor does with a failed gateway call. */
export function handleGatewayError(error: AxiosError): void {
  // The gateway's hard lock (423) and a licence 402 it relays both lock the till's writes.
  useLicenceLockStore.getState().report(error);
  if (isDeviceUnauthorized(error)) {
    handleGatewayUnauthorized();
  }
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
        handleGatewayError(error);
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
