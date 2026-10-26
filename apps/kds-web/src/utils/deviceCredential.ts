/**
 * Storage for the kitchen screen's Site Gateway device credential.
 *
 * `POST /api/pairing/redeem` returns the plaintext credential exactly once; the gateway keeps
 * only its SHA-256 digest. Every later request to the gateway (and, through its proxy, to the
 * cloud) must carry `X-Device-ID` + `X-Device-Credential`.
 *
 * It lives in localStorage on purpose, the same decision pos-web documents at length: the
 * credential is long-lived (it dies only when a manager removes the device), so it has to survive
 * a reload, a browser restart and a power cut in the kitchen, and nothing reachable from page
 * script is safer than anything else reachable from page script. The blast radius is one device
 * on one gateway, revocable in Upravljanje lokalom, and the gateway derives tenant and location
 * from the device row, never from anything this screen sends.
 */

/** Same keys as pos-web, so the cloud start page treats both screens alike. */
const DEVICE_ID_KEY = 'gateway_device_id';
const DEVICE_CREDENTIAL_KEY = 'gateway_device_credential';
const DEVICE_TENANT_KEY = 'gateway_device_tenant_id';
/** What the cloud start page uses to find this gateway again (see utils/startPage.ts). */
const DEVICE_LOCATOR_KEY = 'gateway_device_locator_token';

export interface DeviceCredential {
  deviceId: string;
  credential: string;
  tenantId?: string;
  /** Only set by a pairing through the cloud code (/api/pairing/redeem). */
  locatorToken?: string;
}

/**
 * Reads the stored pair, or null when the screen is not paired. A half-written pair counts as NOT
 * paired: one header without the other is refused like none, so treating it as paired would only
 * hide the real problem behind a loop.
 */
export function readDeviceCredential(): DeviceCredential | null {
  try {
    const deviceId = localStorage.getItem(DEVICE_ID_KEY);
    const credential = localStorage.getItem(DEVICE_CREDENTIAL_KEY);
    if (!deviceId || !credential) return null;
    const tenantId = localStorage.getItem(DEVICE_TENANT_KEY) || undefined;
    const locatorToken = localStorage.getItem(DEVICE_LOCATOR_KEY) || undefined;
    return {
      deviceId,
      credential,
      ...(tenantId ? { tenantId } : {}),
      ...(locatorToken ? { locatorToken } : {}),
    };
  } catch {
    // An unreadable store is an unpaired screen, which shows the code screen instead of crashing.
    return null;
  }
}

export function saveDeviceCredential(value: DeviceCredential): void {
  localStorage.setItem(DEVICE_ID_KEY, value.deviceId);
  localStorage.setItem(DEVICE_CREDENTIAL_KEY, value.credential);
  // Always written (or removed): a re-pairing must never keep the previous restaurant's values.
  if (value.tenantId) localStorage.setItem(DEVICE_TENANT_KEY, value.tenantId);
  else localStorage.removeItem(DEVICE_TENANT_KEY);
  if (value.locatorToken) localStorage.setItem(DEVICE_LOCATOR_KEY, value.locatorToken);
  else localStorage.removeItem(DEVICE_LOCATOR_KEY);
}

export function clearDeviceCredential(): void {
  try {
    localStorage.removeItem(DEVICE_ID_KEY);
    localStorage.removeItem(DEVICE_CREDENTIAL_KEY);
    localStorage.removeItem(DEVICE_TENANT_KEY);
    localStorage.removeItem(DEVICE_LOCATOR_KEY);
  } catch {
    // Nothing useful to do: the navigation to the code screen still happens.
  }
}

export function hasDeviceCredential(): boolean {
  return readDeviceCredential() !== null;
}
