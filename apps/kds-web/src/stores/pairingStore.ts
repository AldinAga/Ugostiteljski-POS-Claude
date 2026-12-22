import { create } from 'zustand';
import { clearBoardCaches } from '@/utils/clearBoardCaches';
import { takePairingNotice } from '@/utils/deviceRejected';
import {
  clearDeviceCredential,
  readDeviceCredential,
  saveDeviceCredential,
} from '@/utils/deviceCredential';
import { useSettingsStore } from '@/stores/settingsStore';

/**
 * Kitchen screen <-> Site Gateway pairing state (gateway origin only).
 *
 * A kitchen screen is paired by asking its gateway to be approved (hooks/useApprovalRequest):
 * the owner approves it in Upravljanje lokalom, or a manager on a till while the internet is
 * down. The gateway then hands the screen its credential once, in this shape:
 *   { device, credential, locatorToken?, deviceType, kitchenStationId }
 * and acceptPairing below stores it. Typed pairing codes are retired.
 */

export type PairingErrorKind =
  | 'unconfigured-gateway'
  | 'network'
  // The approval handed over a till, not a kitchen screen.
  | 'till-device';

export const PAIRING_MESSAGES: Record<PairingErrorKind, string> = {
  'unconfigured-gateway':
    'Gateway još nije povezan sa oblakom, pa se ovaj uređaj ne može povezati. Povežite gateway u Upravljanju lokalom → Povezivanje restorana, pa zatražite odobrenje ponovo.',
  network:
    'Nema veze sa lokalnim Gateway uređajem. Proverite da li je uključen i povezan na mrežu.',
  'till-device':
    'Odobrena je kasa, a ovo je kuhinjski ekran. Odbijte taj uređaj u Upravljanju lokalom → Povezivanje restorana i zatražite odobrenje ponovo.',
};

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
  errorKind: PairingErrorKind | null;
  error: string | null;
  /**
   * Stores what the gateway answered once it handed this screen a credential (the owner, or a
   * manager on a till, approved its request). False (with `error` set) when refused.
   */
  acceptPairing: (response: PairingResponse) => boolean;
  unpair: () => void;
  clearError: () => void;
}

export const usePairingStore = create<PairingState>((set) => ({
  errorKind: null,
  // After a rejection the app reloads onto the pairing screen; the notice says why (read once).
  error: takePairingNotice(),

  acceptPairing: (response) => {
    // A device paired while the gateway has no tenant gets a credential that can never
    // authenticate. Storing it would loop back here with no explanation; say what is wrong.
    if (!response.device?.tenantId) {
      set({
        errorKind: 'unconfigured-gateway',
        error: PAIRING_MESSAGES['unconfigured-gateway'],
      });
      return false;
    }

    // The screen asked as a kitchen screen, so the gateway should only hand it one; a till's
    // identity would leave a screen that cannot show a board. Say so and stay on the screen.
    if (response.deviceType !== 'kds') {
      set({ errorKind: 'till-device', error: PAIRING_MESSAGES['till-device'] });
      return false;
    }

    saveDeviceCredential({
      deviceId: response.device.id,
      credential: response.credential,
      tenantId: response.device.tenantId,
      locatorToken: response.locatorToken,
    });
    // Who this screen is: its location and, when the approval named one, its station. Always
    // written, so a re-pairing never keeps the previous restaurant's.
    useSettingsStore.getState().set({
      locationId: response.device.locationId ?? '',
      kitchenStationId: response.kitchenStationId ?? null,
    });
    set({ error: null, errorKind: null });
    return true;
  },

  unpair: () => {
    clearDeviceCredential();
    clearBoardCaches();
    set({ error: null, errorKind: null });
  },

  clearError: () => set({ error: null, errorKind: null }),
}));

/** Whether the stored credential is complete enough to use; a half-written pair is dropped. */
export function hasUsablePairing(): boolean {
  const stored = readDeviceCredential();
  if (stored && !stored.tenantId) {
    // A pairing without a tenant could only guess a restaurant. Ask to be approved again.
    clearDeviceCredential();
    clearBoardCaches();
    return false;
  }
  return stored !== null;
}
