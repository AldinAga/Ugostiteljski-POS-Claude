import { AxiosError } from 'axios';
import { gatewayClient, PAIRING_ADOPT_PATH } from '@/api/gatewayClient';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import { setPairingNotice } from '@/utils/deviceRejected';
import { useSettingsStore } from '@/stores/settingsStore';

/**
 * Self-adoption after the gateway's LAN address changed ("Samopreuzimanje"), the kitchen screen's
 * half of pos-web's utils/adopt.ts (read that header for the whole story).
 *
 * The cloud start page sends the screen to the gateway's new origin with
 * `#preuzmi=<base64url JSON {locatorToken}>`. With nothing stored on that origin, the screen
 * proves who it is (POST /api/pairing/adopt), which rotates its credential, and stores the result
 * exactly like a redeem, station included. Runs before the app is imported (main.tsx), and the
 * fragment is cleared first whatever happens: it carries a secret.
 */

export const ADOPT_REFUSED_NOTICE =
  'Ekran nije prepoznat na novoj adresi gateway-a. Zatražite odobrenje ponovo.';
export const ADOPT_RATE_LIMITED_NOTICE =
  'Previše pokušaja na novoj adresi gateway-a. Sačekajte nekoliko minuta, pa zatražite odobrenje ponovo.';
export const ADOPT_NETWORK_NOTICE =
  'Nema veze sa gateway-om na novoj adresi. Proverite da li je uključen, pa zatražite odobrenje ponovo.';

interface AdoptResponse {
  device: { id: string; tenantId: string | null; locationId: string | null };
  credential: string;
  deviceType?: string;
  kitchenStationId?: string | null;
}

/** The locator token from `#preuzmi=`, or null when the fragment is absent or unreadable. */
export function readAdoptFragment(hash: string = window.location.hash): string | null {
  const encoded = /^#preuzmi=([A-Za-z0-9_-]+)$/.exec(hash)?.[1];
  if (!encoded) return null;
  try {
    const b64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes)) as { locatorToken?: unknown };
    return typeof value.locatorToken === 'string' && value.locatorToken ? value.locatorToken : null;
  } catch {
    return null;
  }
}

function noticeFor(error: unknown): string {
  const status = (error as AxiosError | undefined)?.response?.status;
  if (status === 429) return ADOPT_RATE_LIMITED_NOTICE;
  // A 4xx is the gateway's verdict: this token names no active screen it knows.
  if (status !== undefined && status >= 400 && status < 500) return ADOPT_REFUSED_NOTICE;
  return ADOPT_NETWORK_NOTICE;
}

/** Never throws: the app boots afterwards either way, paired or on the code screen. */
export async function adoptFromFragment(): Promise<void> {
  if (!window.location.hash.startsWith('#preuzmi=')) return;
  const locatorToken = readAdoptFragment();
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  // A screen that already holds a credential on this origin keeps it: the fragment is ignored.
  if (readDeviceCredential() || !locatorToken) return;

  try {
    const response = await gatewayClient.post<AdoptResponse>(PAIRING_ADOPT_PATH, {
      locatorToken,
      // The gateway refuses another kind's row before it rotates anything.
      expectedType: 'kds',
    });
    if (!response.device.tenantId || response.deviceType !== 'kds') {
      setPairingNotice(ADOPT_REFUSED_NOTICE);
      return;
    }
    saveDeviceCredential({
      deviceId: response.device.id,
      credential: response.credential,
      tenantId: response.device.tenantId,
      locatorToken,
    });
    useSettingsStore.getState().set({
      locationId: response.device.locationId ?? '',
      kitchenStationId: response.kitchenStationId ?? null,
    });
  } catch (error) {
    setPairingNotice(noticeFor(error));
  }
}
