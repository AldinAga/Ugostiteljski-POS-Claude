import axios from 'axios';

/**
 * The gateway's own routes (not the cloud proxy), on the page's origin. Only the pairing routes
 * go through here: they are the calls a not-yet-paired screen must be able to make, so they carry
 * no device credential. Absolute paths on purpose: the app lives under /kuhinja/ but the
 * gateway's API does not.
 */
export const PAIRING_VERIFY_PATH = '/api/pairing/verify';
/** Redeems the 8-character code the cloud issues (gateway origin only). */
export const PAIRING_REDEEM_PATH = '/api/pairing/redeem';
/** A screen on the gateway's NEW address proves itself with its locator token (utils/adopt.ts). */
export const PAIRING_ADOPT_PATH = '/api/pairing/adopt';

const instance = axios.create({
  timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 10000,
  headers: { 'Content-Type': 'application/json' },
});

export const gatewayClient = {
  post: <T>(url: string, data?: unknown) => instance.post<T>(url, data).then((r) => r.data),
};
