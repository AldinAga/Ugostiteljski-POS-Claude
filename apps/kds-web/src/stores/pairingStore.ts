import { create } from 'zustand';
import { isWellFormedCode, normalizeCode } from '@pos/contracts';
import { gatewayClient, PAIRING_REDEEM_PATH, PAIRING_VERIFY_PATH } from '@/api/gatewayClient';
import { takePairingNotice } from '@/utils/deviceRejected';
import {
  clearDeviceCredential,
  readDeviceCredential,
  saveDeviceCredential,
} from '@/utils/deviceCredential';
import { useSettingsStore } from '@/stores/settingsStore';

/**
 * Kitchen screen <-> Site Gateway pairing (gateway origin only).
 *
 * Contract (apps/site-gateway/src/api/routes.ts + components/device-pairing.ts):
 *   POST /api/pairing/redeem  { code: "<8 chars>" }   a code made in Upravljanje lokalom
 *     200 -> { device, credential, locatorToken, deviceType, kitchenStationId }
 *     400/429/500/503 -> { error: { code, message } } with the message already in Serbian
 *   POST /api/pairing/verify  { code: "<6 digits>" }   the older code the gateway minted itself
 *     200 -> { device, credential }
 *
 * The gateway's own Serbian messages are shown, except one that names an admin: the product has
 * no such role for staff, so fixed copy replaces it.
 */

export type PairingErrorKind =
  | 'invalid-code'
  | 'rate-limited'
  | 'unconfigured-gateway'
  | 'network'
  | 'cloud-unreachable'
  | 'other-location'
  | 'gateway-fault'
  // A till's code redeemed on a kitchen screen.
  | 'till-code';

export const PAIRING_MESSAGES: Record<PairingErrorKind, string> = {
  'invalid-code': 'Kod nije ispravan ili je istekao. Zatražite novi kod od menadžera.',
  'rate-limited': 'Previše neuspešnih pokušaja. Sačekajte pre novog pokušaja.',
  'unconfigured-gateway':
    'Gateway još nije povezan sa oblakom, pa se ovaj uređaj ne može povezati. Kod je iskorišćen — u Upravljanju lokalom napravite novi.',
  network:
    'Nema veze sa lokalnim Gateway uređajem. Proverite da li je uključen i povezan na mrežu.',
  'cloud-unreachable':
    'Nema veze sa oblakom. Proverite internet gateway-a ili zamolite menadžera da doda uređaj sa već povezane kase.',
  'other-location':
    'Ovaj kod je napravljen za drugi lokal. U Upravljanju lokalom ovog lokala napravite novi kod.',
  'till-code': 'Ovaj kod je za kasu. U Upravljanju lokalom napravite kod za kuhinjski ekran.',
  'gateway-fault':
    'Gateway ne može da primi kod. Zamolite menadžera da proveri povezanost gateway-a u Upravljanju lokalom.',
};

/**
 * A till code typed as 6 digits: that code was made on a paired till, possibly with no internet,
 * so unlike the 8-character wording it does not send anyone to Upravljanje lokalom.
 */
export const TILL_CODE_OFFLINE_MESSAGE = 'Ovaj kod je za kasu. Napravite kod za kuhinjski ekran.';

const DEFAULT_RETRY_AFTER_SECONDS = 5 * 60;

interface PairedDeviceResponse {
  id: string;
  tenantId: string | null;
  locationId: string | null;
}

export interface PairingResponse {
  device: PairedDeviceResponse;
  credential: string;
  locatorToken?: string;
  deviceType?: string;
  kitchenStationId?: string | null;
}

interface PairingState {
  isSubmitting: boolean;
  errorKind: PairingErrorKind | null;
  error: string | null;
  /** Set only for 'rate-limited', from the gateway's Retry-After header. */
  retryAfterSeconds: number | null;
  pair: (code: string) => Promise<boolean>;
  /**
   * Stores what the gateway answered once it handed this screen a credential: after a redeemed
   * code, and after the owner approved the screen's request (hooks/useApprovalRequest). One
   * function for both, so the tenant and device-type checks cannot drift apart. `via: 'verify'`
   * is the older 6-digit route, whose answer may carry no type. False (with `error` set) when
   * refused.
   */
  acceptPairing: (response: PairingResponse, via?: 'redeem' | 'verify') => boolean;
  unpair: () => void;
  clearError: () => void;
}

export function parseRetryAfterSeconds(raw: unknown): number {
  const seconds = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.ceil(seconds);
}

/** "Sačekajte oko 5 minuta." / "…oko 45 sekundi." — rounded up, no false precision. */
export function formatRetryAfter(seconds: number): string {
  if (seconds < 90) return `Sačekajte oko ${seconds} sekundi i pokušajte ponovo.`;
  return `Sačekajte oko ${Math.ceil(seconds / 60)} minuta i pokušajte ponovo.`;
}

interface ErrorLike {
  response?: { status?: number; data?: unknown; headers?: Record<string, unknown> };
}

function gatewayErrorBody(error: unknown): { code?: string; message?: string } {
  const data = (error as ErrorLike | undefined)?.response?.data as
    { error?: { code?: unknown; message?: unknown } } | undefined;
  const body = data?.error;
  return {
    code: typeof body?.code === 'string' ? body.code : undefined,
    message: typeof body?.message === 'string' ? body.message : undefined,
  };
}

function usableServerMessage(message: string | undefined): string | undefined {
  return message && !/admin/i.test(message) ? message : undefined;
}

export function classifyPairingError(error: unknown): {
  kind: PairingErrorKind;
  retryAfterSeconds: number | null;
  serverMessage?: string;
} {
  const status = (error as ErrorLike | undefined)?.response?.status;
  const { code, message } = gatewayErrorBody(error);
  if (status === 429) {
    const headers = (error as ErrorLike).response?.headers;
    return {
      kind: 'rate-limited',
      retryAfterSeconds: parseRetryAfterSeconds(headers?.['retry-after']),
    };
  }
  if (status === 400 && code === 'DEVICE_TYPE_MISMATCH') {
    return {
      kind: 'till-code',
      retryAfterSeconds: null,
      serverMessage: usableServerMessage(message) ?? TILL_CODE_OFFLINE_MESSAGE,
    };
  }
  if (status === 400 && code === 'CODE_OTHER_LOCATION') {
    return {
      kind: 'other-location',
      retryAfterSeconds: null,
      serverMessage: usableServerMessage(message),
    };
  }
  if (code === 'CLOUD_UNREACHABLE') {
    return {
      kind: 'cloud-unreachable',
      retryAfterSeconds: null,
      serverMessage: usableServerMessage(message),
    };
  }
  if (
    code &&
    [
      'GATEWAY_NOT_LINKED',
      'GATEWAY_REJECTED',
      'LOCAL_STORE_FAILED',
      'CLOUD_CLAIM_MISMATCH',
    ].includes(code)
  ) {
    return {
      kind: 'gateway-fault',
      retryAfterSeconds: null,
      serverMessage: usableServerMessage(message),
    };
  }
  // "Invalid" and "expired" mean the same at the counter: get another code.
  if (status === 400) return { kind: 'invalid-code', retryAfterSeconds: null };
  return { kind: 'network', retryAfterSeconds: null };
}

export const usePairingStore = create<PairingState>((set, get) => ({
  isSubmitting: false,
  errorKind: null,
  // After a rejection the app reloads onto the code screen; the notice says why (read once).
  error: takePairingNotice(),
  retryAfterSeconds: null,

  pair: async (code: string) => {
    set({ isSubmitting: true, error: null, errorKind: null, retryAfterSeconds: null });

    // The code's shape decides the route: 8 characters from the cloud's alphabet redeem through
    // the cloud, 6 digits are the old gateway-minted code. Anything else is no code at all, so
    // nothing is sent (and no rate-limit slot is spent).
    const normalized = normalizeCode(code);
    let path: string;
    if (isWellFormedCode(normalized)) path = PAIRING_REDEEM_PATH;
    else if (/^[0-9]{6}$/.test(normalized)) path = PAIRING_VERIFY_PATH;
    else {
      set({
        isSubmitting: false,
        errorKind: 'invalid-code',
        error: PAIRING_MESSAGES['invalid-code'],
      });
      return false;
    }

    try {
      // The 6-digit gateway code carries the kind of device it was made for; saying which kind is
      // asking lets the gateway refuse a till's code before it stores anything.
      const response = await gatewayClient.post<PairingResponse>(
        path,
        path === PAIRING_VERIFY_PATH
          ? { code: normalized, deviceType: 'kds' }
          : { code: normalized }
      );

      return get().acceptPairing(response, path === PAIRING_REDEEM_PATH ? 'redeem' : 'verify');
    } catch (err) {
      const { kind, retryAfterSeconds, serverMessage } = classifyPairingError(err);
      const message =
        kind === 'rate-limited' && retryAfterSeconds !== null
          ? `${PAIRING_MESSAGES['rate-limited']} ${formatRetryAfter(retryAfterSeconds)}`
          : (serverMessage ?? PAIRING_MESSAGES[kind]);
      set({ isSubmitting: false, errorKind: kind, error: message, retryAfterSeconds });
      return false;
    }
  },

  acceptPairing: (response, via = 'redeem') => {
    // A device paired while the gateway has no tenant gets a credential that can never
    // authenticate. Storing it would loop back here with no explanation; say what is wrong.
    if (!response.device?.tenantId) {
      set({
        isSubmitting: false,
        errorKind: 'unconfigured-gateway',
        error: PAIRING_MESSAGES['unconfigured-gateway'],
      });
      return false;
    }

    // The code is spent either way, but a till is not a kitchen screen: storing it would leave
    // a screen that cannot show a board. Say so and stay on the code screen. (verify, the old
    // route, sends no type.) A 6-digit answer that names a type is held to the same rule, in
    // wording that needs no internet.
    const refusedType =
      via === 'redeem'
        ? response.deviceType !== 'kds'
        : response.deviceType !== undefined && response.deviceType !== 'kds';
    if (refusedType) {
      set({
        isSubmitting: false,
        errorKind: 'till-code',
        error: via === 'redeem' ? PAIRING_MESSAGES['till-code'] : TILL_CODE_OFFLINE_MESSAGE,
      });
      return false;
    }

    saveDeviceCredential({
      deviceId: response.device.id,
      credential: response.credential,
      tenantId: response.device.tenantId,
      locatorToken: response.locatorToken,
    });
    // Who this screen is: its location and, when the code named one, its station. Always
    // written, so a re-pairing never keeps the previous restaurant's.
    useSettingsStore.getState().set({
      locationId: response.device.locationId ?? '',
      kitchenStationId: response.kitchenStationId ?? null,
    });
    set({ isSubmitting: false, error: null, errorKind: null, retryAfterSeconds: null });
    return true;
  },

  unpair: () => {
    clearDeviceCredential();
    set({ error: null, errorKind: null, retryAfterSeconds: null });
  },

  clearError: () => set({ error: null, errorKind: null, retryAfterSeconds: null }),
}));

/** Whether the stored credential is complete enough to use; a half-written pair is dropped. */
export function hasUsablePairing(): boolean {
  const stored = readDeviceCredential();
  if (stored && !stored.tenantId) {
    // A pairing without a tenant could only guess a restaurant. Ask for a new code instead.
    clearDeviceCredential();
    return false;
  }
  return stored !== null;
}
