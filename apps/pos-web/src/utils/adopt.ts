import { AxiosError } from 'axios';
import { gatewayClient, PAIRING_ADOPT_PATH } from '@/api/gatewayClient';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import { setPairingNotice } from '@/utils/deviceRejected';

/**
 * Self-adoption after the gateway's LAN address changed ("Samopreuzimanje").
 *
 * The credential lives in localStorage, which is per origin. When DHCP gives the gateway a new
 * address, the cloud start page (apps/admin-web/app/uredjaj) sends the till to the new origin,
 * where nothing is stored, and appends `#preuzmi=<base64url JSON {locatorToken}>`. The till
 * proves who it is with that token (POST /api/pairing/adopt on the gateway), which rotates the
 * credential and answers like a redeem, and the result is stored exactly like a redeem.
 *
 * Runs once, before the app is imported (see main.tsx), so every store reads the adopted
 * credential when it is created. The fragment is cleared first, whatever happens: it carries a
 * secret and must not stay in the address bar or history.
 */

export const ADOPT_REFUSED_NOTICE =
  'Uređaj nije prepoznat na novoj adresi gateway-a. Zatražite odobrenje ponovo.';
export const ADOPT_RATE_LIMITED_NOTICE =
  'Previše pokušaja na novoj adresi gateway-a. Sačekajte nekoliko minuta, pa zatražite odobrenje ponovo.';
export const ADOPT_NETWORK_NOTICE =
  'Nema veze sa gateway-om na novoj adresi. Proverite da li je uključen, pa zatražite odobrenje ponovo.';

interface AdoptResponse {
  device: { id: string; tenantId: string | null };
  credential: string;
  deviceType?: string;
}

/** The locator token from `#preuzmi=`, or null when the fragment is absent or unreadable. */
export function readAdoptFragment(hash: string = window.location.hash): string | null {
  const match = /^#preuzmi=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!match) return null;
  try {
    const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes)) as { locatorToken?: unknown };
    return typeof value.locatorToken === 'string' && value.locatorToken ? value.locatorToken : null;
  } catch {
    return null;
  }
}

function clearFragment(): void {
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
}

function noticeFor(error: unknown): string {
  const status = (error as AxiosError | undefined)?.response?.status;
  if (status === 429) return ADOPT_RATE_LIMITED_NOTICE;
  // A 4xx is the gateway's verdict: this token names no active terminal it knows.
  if (status !== undefined && status >= 400 && status < 500) return ADOPT_REFUSED_NOTICE;
  return ADOPT_NETWORK_NOTICE;
}

/** Never throws: the app boots afterwards either way, paired or on "Čeka odobrenje". */
export async function adoptFromFragment(): Promise<void> {
  if (!window.location.hash.startsWith('#preuzmi=')) return;
  const locatorToken = readAdoptFragment();
  clearFragment();
  // A till that already holds a credential on this origin keeps it: the fragment is ignored.
  if (readDeviceCredential() || !locatorToken) return;

  try {
    const response = await gatewayClient.post<AdoptResponse>(PAIRING_ADOPT_PATH, {
      locatorToken,
      // The gateway refuses another kind's row before it rotates anything.
      expectedType: 'pos',
    });
    // Same rules as a redeem: a credential without a tenant can never authenticate, and a
    // kitchen screen's identity is no till's.
    if (!response.device.tenantId || response.deviceType !== 'pos') {
      setPairingNotice(ADOPT_REFUSED_NOTICE);
      return;
    }
    saveDeviceCredential({
      deviceId: response.device.id,
      credential: response.credential,
      tenantId: response.device.tenantId,
      locatorToken,
    });
  } catch (error) {
    setPairingNotice(noticeFor(error));
  }
}
