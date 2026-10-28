import { create } from 'zustand';
import { AxiosError } from 'axios';
import { isWellFormedCode, normalizeCode } from '@pos/contracts';
import { gatewayClient, PAIRING_REDEEM_PATH, PAIRING_VERIFY_PATH } from '@/api/gatewayClient';
import { servedByGateway } from '@/utils/gatewayMode';
import { takePairingNotice } from '@/utils/deviceRejected';
import {
  clearDeviceCredential,
  readDeviceCredential,
  saveDeviceCredential,
} from '@/utils/deviceCredential';

/**
 * Terminal <-> Site Gateway pairing.
 *
 * Contract (apps/site-gateway/src/api/routes.ts + components/device-pairing.ts):
 *   POST /api/pairing/verify  { code: "<6 digits>", name?: string }
 *     200 -> { device: PairedDevice, credential: "<64 hex chars>" }   <- plaintext, ONCE
 *     400 -> { error: "Invalid or expired pairing code" | "Pairing code expired" }
 *     429 -> { error: "Too many pairing attempts. Try again later." } + Retry-After: <seconds>
 *
 *   POST /api/pairing/redeem  { code: "<8 chars>", name?: string }   (gateway origin, cloud code)
 *     200 -> the same plus { locatorToken, deviceType, kitchenStationId }
 *     400/429/500/503 -> { error: { code, message } } with the message already in Serbian
 *
 * The legacy verify route's error strings are English and written for an operator reading logs.
 * They are NOT surfaced to the cashier; each status is mapped to Serbian copy that says what to
 * DO. The redeem route's own Serbian messages are shown (see classifyPairingError).
 */

export type PairingErrorKind =
  | 'invalid-code'
  | 'rate-limited'
  | 'unconfigured-gateway'
  | 'network'
  // Gateway origin only (POST /api/pairing/redeem):
  | 'cloud-unreachable'
  | 'other-location'
  | 'gateway-fault'
  // A kitchen-screen code redeemed on a till.
  | 'kitchen-code';

interface PairedDeviceResponse {
  id: string;
  siteId: string;
  name: string | null;
  tenantId: string | null;
  locationId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface VerifyPairingResponse {
  device: PairedDeviceResponse;
  credential: string;
  /** Redeem only: what the cloud start page uses to find this gateway again. */
  locatorToken?: string;
  deviceType?: string;
}

export const PAIRING_MESSAGES: Record<PairingErrorKind, string> = {
  'invalid-code': 'Kod nije ispravan ili je istekao. Zatražite novi kod od menadžera.',
  // The limiter's window is 5 minutes and its Retry-After says so; the concrete wait is appended
  // at runtime. A cashier hitting this needs to know it is a WAIT, not a broken terminal —
  // showing a raw "429" (or the gateway's English text) would send them to look for a manager
  // for something that fixes itself.
  'rate-limited': 'Previše neuspešnih pokušaja. Sačekajte pre novog pokušaja.',
  // Reachable only on an otherwise SUCCESSFUL redemption, see below.
  'unconfigured-gateway':
    'Gateway još nije povezan sa oblakom, pa se ovaj uređaj ne može povezati. Kod je iskorišćen — u Upravljanju lokalom napravite novi.',
  network:
    'Nema veze sa lokalnim Gateway uređajem. Proverite da li je uključen i povezan na mrežu.',
  // The gateway's own Serbian answers are shown when it sends one (it knows the detail); these
  // are the same words for when the body is missing or unusable.
  'cloud-unreachable':
    'Nema veze sa oblakom. Proverite internet gateway-a ili zamolite menadžera da doda uređaj sa već povezane kase.',
  'other-location':
    'Ovaj kod je napravljen za drugi lokal. U Upravljanju lokalom ovog lokala napravite novi kod.',
  'kitchen-code': 'Ovaj kod je za kuhinjski ekran. U Upravljanju lokalom napravite kod za kasu.',
  'gateway-fault':
    'Gateway ne može da primi kod. Zamolite menadžera da proveri povezanost gateway-a u Upravljanju lokalom.',
};

/**
 * A kitchen code typed as 6 digits: that code was made on a paired till, possibly with no internet,
 * so unlike the 8-character wording it does not send anyone to Upravljanje lokalom.
 */
export const KITCHEN_CODE_OFFLINE_MESSAGE =
  'Ovaj kod je za kuhinjski ekran. Napravite kod za kasu.';

export const REPAIR_MESSAGE = 'Terminal treba ponovo povezati — zatražite novi kod od menadžera.';

interface PairingState {
  /** Null when unpaired. Shown on the pairing screen after success so an operator can log it. */
  deviceId: string | null;
  isPaired: boolean;
  isSubmitting: boolean;
  errorKind: PairingErrorKind | null;
  error: string | null;
  /** Set only for 'rate-limited', from the gateway's Retry-After header. */
  retryAfterSeconds: number | null;

  pair: (code: string, name?: string) => Promise<boolean>;
  /**
   * Stores what the gateway answered once it handed this till a credential: after a redeemed
   * code, and after the owner approved the till's request (features/pairing). One function for
   * both, so the tenant and device-type checks cannot drift apart. `via: 'verify'` is the older
   * 6-digit route, whose answer may carry no type. False (with `error` set) when refused.
   */
  acceptPairing: (response: VerifyPairingResponse, via?: 'redeem' | 'verify') => boolean;
  unpair: () => void;
  clearError: () => void;
}

/**
 * Parses `Retry-After`. The gateway sends delta-seconds (PairingAttemptLimiter.retryAfterSeconds),
 * but a proxy in between may not forward it at all, so a missing/garbage value falls back to the
 * limiter's own 5-minute window rather than to "unknown" — a cashier needs a number to wait on.
 */
const DEFAULT_RETRY_AFTER_SECONDS = 5 * 60;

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

/** The gateway's {error:{code,message}} body, when the failure carried one. */
function gatewayErrorBody(error: unknown): { code?: string; message?: string } {
  const data = (error as AxiosError | undefined)?.response?.data as
    { error?: { code?: unknown; message?: unknown } } | undefined;
  const body = data?.error;
  return {
    code: typeof body?.code === 'string' ? body.code : undefined,
    message: typeof body?.message === 'string' ? body.message : undefined,
  };
}

/**
 * A gateway-written message is shown as is, except one that names an admin: the product has no
 * such role for staff (the back office is Upravljanje lokalom), so the fixed copy replaces it.
 */
function usableServerMessage(message: string | undefined): string | undefined {
  return message && !/admin/i.test(message) ? message : undefined;
}

export function classifyPairingError(error: unknown): {
  kind: PairingErrorKind;
  retryAfterSeconds: number | null;
  /** The gateway's own wording for this failure, when it sent a usable one. */
  serverMessage?: string;
} {
  const status = (error as AxiosError | undefined)?.response?.status;
  const { code, message } = gatewayErrorBody(error);
  if (status === 429) {
    const headers = (error as AxiosError).response?.headers as Record<string, unknown> | undefined;
    return {
      kind: 'rate-limited',
      retryAfterSeconds: parseRetryAfterSeconds(headers?.['retry-after']),
    };
  }
  if (status === 400 && code === 'DEVICE_TYPE_MISMATCH') {
    return {
      kind: 'kitchen-code',
      retryAfterSeconds: null,
      serverMessage: usableServerMessage(message) ?? KITCHEN_CODE_OFFLINE_MESSAGE,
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
  if (status === 400) {
    // The gateway distinguishes "invalid" from "expired" in its body, but both mean the same
    // thing at the counter — this code is no good, get another one — so they share one message.
    return { kind: 'invalid-code', retryAfterSeconds: null };
  }
  return { kind: 'network', retryAfterSeconds: null };
}

export const usePairingStore = create<PairingState>((set, get) => {
  // Read synchronously at store creation rather than in a mount effect: an async "am I paired?"
  // check would flash the pairing screen (or the orders screen) on every boot of an already
  // paired till. localStorage is synchronous, so there is no reason to have a loading state.
  let stored = readDeviceCredential();
  // A pairing saved by an older bundle has no tenant, and without one the terminal would have
  // to guess a restaurant. Drop it and ask for a new code instead.
  // After a rejection the app reloads onto this screen; the notice says why (read once).
  let initialError: string | null = takePairingNotice();
  if (stored && !stored.tenantId) {
    clearDeviceCredential();
    stored = null;
    initialError = REPAIR_MESSAGE;
  }

  return {
    deviceId: stored?.deviceId ?? null,
    isPaired: stored !== null,
    isSubmitting: false,
    errorKind: null,
    error: initialError,
    retryAfterSeconds: null,

    pair: async (code: string, name?: string) => {
      set({ isSubmitting: true, error: null, errorKind: null, retryAfterSeconds: null });

      // On the gateway origin the code's shape decides the route: 8 characters from the cloud's
      // alphabet redeem through the cloud, 6 digits are the old gateway-minted code. Anything else
      // is no code at all, so nothing is sent (and no rate-limit slot is spent).
      let path = PAIRING_VERIFY_PATH;
      let sentCode = code;
      if (servedByGateway()) {
        const normalized = normalizeCode(code);
        if (isWellFormedCode(normalized)) {
          path = PAIRING_REDEEM_PATH;
          sentCode = normalized;
        } else if (/^[0-9]{6}$/.test(normalized)) {
          sentCode = normalized;
        } else {
          set({
            isSubmitting: false,
            errorKind: 'invalid-code',
            error: PAIRING_MESSAGES['invalid-code'],
          });
          return false;
        }
      }

      try {
        const response = await gatewayClient.post<VerifyPairingResponse>(
          path,
          // The 6-digit gateway code carries the kind of device it was made for; saying which kind
          // is asking lets the gateway refuse a kitchen code before it stores anything.
          path === PAIRING_VERIFY_PATH
            ? { code: sentCode, deviceType: 'pos', ...(name ? { name } : {}) }
            : name
              ? { code: sentCode, name }
              : { code: sentCode }
        );

        return get().acceptPairing(response, path === PAIRING_REDEEM_PATH ? 'redeem' : 'verify');
      } catch (err) {
        const { kind, retryAfterSeconds, serverMessage } = classifyPairingError(err);
        const message =
          kind === 'rate-limited' && retryAfterSeconds !== null
            ? `${PAIRING_MESSAGES['rate-limited']} ${formatRetryAfter(retryAfterSeconds)}`
            : (serverMessage ?? PAIRING_MESSAGES[kind]);
        set({
          isSubmitting: false,
          errorKind: kind,
          error: message,
          retryAfterSeconds,
          isPaired: false,
        });
        return false;
      }
    },

    acceptPairing: (response, via = 'redeem') => {
      // A device paired while the gateway has no TENANT_ID configured gets a credential that
      // can never authenticate: DeviceAuthService returns DEVICE_NOT_PROVISIONED (and the same
      // uniform 401) for a row with a null tenant_id. Storing it would leave the terminal
      // looking paired and 401-ing on every order — a loop back to this screen with no
      // explanation. Detect it here, where we can still say what is actually wrong.
      if (!response.device?.tenantId) {
        set({
          isSubmitting: false,
          errorKind: 'unconfigured-gateway',
          error: PAIRING_MESSAGES['unconfigured-gateway'],
        });
        return false;
      }

      // The code is spent either way, but a kitchen screen is not a till: it has no staff
      // session, so storing it would leave a till that can never log anyone in. Say so and
      // stay on the code screen. (An older gateway's verify sends no type.)
      // A gateway that answers verify with a type says the same thing in the same words, minus
      // the advice about Upravljanje lokalom (a 6-digit code needs no internet).
      const refusedType =
        via === 'redeem'
          ? response.deviceType !== 'pos'
          : response.deviceType !== undefined && response.deviceType !== 'pos';
      if (refusedType) {
        set({
          isSubmitting: false,
          errorKind: 'kitchen-code',
          error: via === 'redeem' ? PAIRING_MESSAGES['kitchen-code'] : KITCHEN_CODE_OFFLINE_MESSAGE,
        });
        return false;
      }

      saveDeviceCredential({
        deviceId: response.device.id,
        credential: response.credential,
        // The gateway's own device row says which restaurant this terminal belongs to.
        tenantId: response.device.tenantId,
        locatorToken: response.locatorToken,
      });
      set({
        deviceId: response.device.id,
        isPaired: true,
        isSubmitting: false,
        error: null,
        errorKind: null,
        retryAfterSeconds: null,
      });
      return true;
    },

    unpair: () => {
      clearDeviceCredential();
      set({
        deviceId: null,
        isPaired: false,
        error: null,
        errorKind: null,
        retryAfterSeconds: null,
      });
    },

    clearError: () => set({ error: null, errorKind: null, retryAfterSeconds: null }),
  };
});
