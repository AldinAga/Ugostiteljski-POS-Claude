import { create } from 'zustand';
import { AxiosError } from 'axios';
import { gatewayClient, PAIRING_VERIFY_PATH } from '@/api/gatewayClient';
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
 * The gateway's own error strings are English and written for an operator reading logs. They are
 * NOT surfaced to the cashier; each status is mapped to Serbian copy that says what to DO.
 */

export type PairingErrorKind = 'invalid-code' | 'rate-limited' | 'unconfigured-gateway' | 'network';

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

interface VerifyPairingResponse {
  device: PairedDeviceResponse;
  credential: string;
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
    'Gateway nije podešen (nedostaje TENANT_ID) pa terminal ne može da se poveže. Pozovite administratora — kod je iskorišćen, biće potreban novi.',
  network:
    'Nema veze sa lokalnim Gateway uređajem. Proverite da li je uključen i povezan na mrežu.',
};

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

export function classifyPairingError(error: unknown): {
  kind: PairingErrorKind;
  retryAfterSeconds: number | null;
} {
  const status = (error as AxiosError | undefined)?.response?.status;
  if (status === 429) {
    const headers = (error as AxiosError).response?.headers as Record<string, unknown> | undefined;
    return {
      kind: 'rate-limited',
      retryAfterSeconds: parseRetryAfterSeconds(headers?.['retry-after']),
    };
  }
  if (status === 400) {
    // The gateway distinguishes "invalid" from "expired" in its body, but both mean the same
    // thing at the counter — this code is no good, get another one — so they share one message.
    return { kind: 'invalid-code', retryAfterSeconds: null };
  }
  return { kind: 'network', retryAfterSeconds: null };
}

export const usePairingStore = create<PairingState>((set) => {
  // Read synchronously at store creation rather than in a mount effect: an async "am I paired?"
  // check would flash the pairing screen (or the orders screen) on every boot of an already
  // paired till. localStorage is synchronous, so there is no reason to have a loading state.
  let stored = readDeviceCredential();
  // A pairing saved by an older bundle has no tenant, and without one the terminal would have
  // to guess a restaurant. Drop it and ask for a new code instead.
  let initialError: string | null = null;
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

      try {
        const response = await gatewayClient.post<VerifyPairingResponse>(
          PAIRING_VERIFY_PATH,
          name ? { code, name } : { code }
        );

        // A device paired while the gateway has no TENANT_ID configured gets a credential that
        // can never authenticate: DeviceAuthService returns DEVICE_NOT_PROVISIONED (and the same
        // uniform 401) for a row with a null tenant_id. Storing it would leave the terminal
        // looking paired and 401-ing on every order — a loop back to this screen with no
        // explanation. Detect it here, where we can still say what is actually wrong.
        if (!response.device.tenantId) {
          set({
            isSubmitting: false,
            errorKind: 'unconfigured-gateway',
            error: PAIRING_MESSAGES['unconfigured-gateway'],
          });
          return false;
        }

        saveDeviceCredential({
          deviceId: response.device.id,
          credential: response.credential,
          // The gateway's own device row says which restaurant this terminal belongs to.
          tenantId: response.device.tenantId,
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
      } catch (err) {
        const { kind, retryAfterSeconds } = classifyPairingError(err);
        const message =
          kind === 'rate-limited' && retryAfterSeconds !== null
            ? `${PAIRING_MESSAGES['rate-limited']} ${formatRetryAfter(retryAfterSeconds)}`
            : PAIRING_MESSAGES[kind];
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
