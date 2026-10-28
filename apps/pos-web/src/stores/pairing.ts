import { create } from 'zustand';
import { takePairingNotice } from '@/utils/deviceRejected';
import {
  clearDeviceCredential,
  readDeviceCredential,
  saveDeviceCredential,
} from '@/utils/deviceCredential';

/**
 * Terminal <-> Site Gateway pairing state.
 *
 * A till is paired by asking its gateway to be approved (features/pairing): the owner approves it
 * in Upravljanje lokalom, or a manager on another till while the internet is down. The gateway
 * then hands the till its credential once, in this shape:
 *   { device: PairedDevice, credential: "<64 hex chars>", locatorToken?, deviceType, kitchenStationId }
 * and acceptPairing below stores it. Typed pairing codes are retired.
 */

export type PairingErrorKind =
  | 'unconfigured-gateway'
  | 'network'
  // The approval handed over a kitchen screen, not a till.
  | 'kitchen-device';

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
  /** Cloud approvals only: what the cloud start page uses to find this gateway again. */
  locatorToken?: string;
  deviceType?: string;
}

export const PAIRING_MESSAGES: Record<PairingErrorKind, string> = {
  // Reachable only on an otherwise SUCCESSFUL approval, see acceptPairing.
  'unconfigured-gateway':
    'Gateway još nije povezan sa oblakom, pa se ovaj uređaj ne može povezati. Povežite gateway u Upravljanju lokalom → Povezivanje restorana, pa zatražite odobrenje ponovo.',
  network:
    'Nema veze sa lokalnim Gateway uređajem. Proverite da li je uključen i povezan na mrežu.',
  'kitchen-device':
    'Odobren je kuhinjski ekran, a ovo je kasa. Odbijte taj uređaj u Upravljanju lokalom → Povezivanje restorana i zatražite odobrenje ponovo.',
};

export const REPAIR_MESSAGE = 'Terminal treba ponovo povezati — zatražite odobrenje.';

interface PairingState {
  /** Null when unpaired. */
  deviceId: string | null;
  isPaired: boolean;
  errorKind: PairingErrorKind | null;
  error: string | null;

  /**
   * Stores what the gateway answered once it handed this till a credential (the owner, or a
   * manager on a till, approved its request). False (with `error` set) when refused.
   */
  acceptPairing: (response: VerifyPairingResponse) => boolean;
  unpair: () => void;
  clearError: () => void;
}

export const usePairingStore = create<PairingState>((set) => {
  // Read synchronously at store creation rather than in a mount effect: an async "am I paired?"
  // check would flash the pairing screen (or the orders screen) on every boot of an already
  // paired till. localStorage is synchronous, so there is no reason to have a loading state.
  let stored = readDeviceCredential();
  // A pairing saved by an older bundle has no tenant, and without one the terminal would have
  // to guess a restaurant. Drop it and ask to be approved again instead.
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
    errorKind: null,
    error: initialError,

    acceptPairing: (response) => {
      // A device paired while the gateway has no TENANT_ID configured gets a credential that
      // can never authenticate: DeviceAuthService returns DEVICE_NOT_PROVISIONED (and the same
      // uniform 401) for a row with a null tenant_id. Storing it would leave the terminal
      // looking paired and 401-ing on every order — a loop back to this screen with no
      // explanation. Detect it here, where we can still say what is actually wrong.
      if (!response.device?.tenantId) {
        set({
          errorKind: 'unconfigured-gateway',
          error: PAIRING_MESSAGES['unconfigured-gateway'],
        });
        return false;
      }

      // The till asked as a till, so the gateway should only ever hand it a till; a kitchen
      // screen has no staff session, and storing one here would leave a till that can never log
      // anyone in. Say so and stay on the pairing screen.
      if (response.deviceType !== 'pos') {
        set({ errorKind: 'kitchen-device', error: PAIRING_MESSAGES['kitchen-device'] });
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
        error: null,
        errorKind: null,
      });
      return true;
    },

    unpair: () => {
      clearDeviceCredential();
      set({ deviceId: null, isPaired: false, error: null, errorKind: null });
    },

    clearError: () => set({ error: null, errorKind: null }),
  };
});
