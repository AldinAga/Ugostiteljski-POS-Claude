import axios, {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';
import { config as appConfig } from '@/utils/config';
import { clearDeviceCredential, readDeviceCredential } from '@/utils/deviceCredential';
import { readEmployeeAssertion } from '@/utils/employeeAssertion';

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

/** Header names must match DEVICE_ID_HEADER / DEVICE_CREDENTIAL_HEADER on the gateway. */
export const DEVICE_ID_HEADER = 'X-Device-ID';
export const DEVICE_CREDENTIAL_HEADER = 'X-Device-Credential';
/** Must match EMPLOYEE_ASSERTION_HEADER on the gateway (core/employee-assertion.ts). */
export const EMPLOYEE_ASSERTION_HEADER = 'X-Employee-Assertion';

/**
 * The one gateway path a terminal calls WITHOUT a credential — redeeming its pairing code.
 * Sending a stale credential here would be harmless (the route is exempt, the hook never looks)
 * but pointless, and it would muddy the invariant that this path is the unauthenticated one.
 */
export const PAIRING_VERIFY_PATH = '/api/pairing/verify';

/** Where an unauthenticated terminal is sent. Must match the route registered in App.tsx. */
export const PAIRING_ROUTE = '/pairing';

/** POST /orders/:id/payments/:pid/void and /orders/:id/items/:iid/void on the gateway. */
function isVoidRequest(url: string | undefined): boolean {
  const path = (url ?? '').split('?')[0] ?? '';
  return /^\/?orders\/[^/]+\/(payments|items)\/[^/]+\/void$/.test(
    path.replace(/^https?:\/\/[^/]+/, '')
  );
}

function isPairingRequest(url: string | undefined): boolean {
  return (url ?? '').includes(PAIRING_VERIFY_PATH);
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
  // The device says which till; this says which employee. Only the void routes need it, and it
  // is a bearer statement, so it is not sprayed across every gateway request.
  const assertion = isVoidRequest(requestConfig.url) ? readEmployeeAssertion() : null;
  if (assertion) {
    requestConfig.headers.set(EMPLOYEE_ASSERTION_HEADER, assertion);
  }
  return requestConfig;
}

/** True for the gateway's uniform device-auth rejection. */
export function isDeviceUnauthorized(error: AxiosError): boolean {
  return error.response?.status === 401 && !isPairingRequest(error.config?.url);
}

/**
 * Reaction to a gateway 401: drop the credential and go to the pairing screen.
 *
 * The gateway answers ONE uniform 401 for unknown device / revoked device / wrong credential
 * (device-auth.ts returns the same body for all three, on purpose — anything finer is a
 * device-id enumeration oracle). So this cannot and does not try to tell those cases apart, and
 * the cashier-facing copy on the pairing screen must not pretend to either. What all three mean
 * operationally is identical: the credential this terminal holds is dead and only a fresh
 * pairing brings it back.
 *
 * There is no retry and no refresh. A gateway credential has no refresh flow — it is minted once
 * at redemption and never reissued — so retrying a 401 can only ever produce another 401. Every
 * retry would also spend one of the ten failed-attempt slots the operator will need in a moment
 * to actually re-pair. Clear once, redirect once, stop.
 */
export function handleGatewayUnauthorized(): void {
  clearDeviceCredential();
  if (window.location.pathname !== PAIRING_ROUTE) {
    // Full navigation rather than a router push: this is called from an axios interceptor with
    // no router context, and a hard reload also drops any in-memory state built against the now
    // invalid credential. Same pattern as apiClient's 401 -> /login redirect.
    window.location.href = PAIRING_ROUTE;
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
