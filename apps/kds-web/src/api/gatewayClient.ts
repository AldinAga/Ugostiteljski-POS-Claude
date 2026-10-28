import axios from 'axios';

/**
 * The gateway's own routes (not the cloud proxy), on the page's origin. Only the adopt route goes
 * through here: a screen on the gateway's new address holds no credential there yet, so none is
 * carried. (Asking to be approved uses plain fetch, in hooks/useApprovalRequest.) Absolute paths on purpose: the app lives under /kuhinja/ but the
 * gateway's API does not.
 */
/** A screen on the gateway's NEW address proves itself with its locator token (utils/adopt.ts). */
export const PAIRING_ADOPT_PATH = '/api/pairing/adopt';

const instance = axios.create({
  timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 10000,
  headers: { 'Content-Type': 'application/json' },
});

export const gatewayClient = {
  post: <T>(url: string, data?: unknown) => instance.post<T>(url, data).then((r) => r.data),
};
