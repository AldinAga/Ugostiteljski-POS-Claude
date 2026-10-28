/**
 * Storage for the kitchen screen's Site Gateway device credential.
 *
 * An approved pairing request hands over the plaintext credential exactly once; the gateway keeps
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

/**
 * Prefixed `kds_` because the kitchen screen is not alone on its origin. Behind the site gateway
 * the kitchen screen (`/kuhinja/`) and the till (`/kasa/`) are served from the SAME origin, and
 * localStorage is per origin, not per path. These keys used to be the till's own names: pairing a
 * kitchen screen in a browser that already held a till overwrote the till's credential (the till
 * then spoke to the cloud as this screen and was refused with 403), and either app could read the
 * other's. pos-web uses the same names with `pos_`.
 */
const DEVICE_ID_KEY = 'kds_gateway_device_id';
const DEVICE_CREDENTIAL_KEY = 'kds_gateway_device_credential';
const DEVICE_TENANT_KEY = 'kds_gateway_device_tenant_id';
/** What the cloud start page uses to find this gateway again (see utils/startPage.ts). */
const DEVICE_LOCATOR_KEY = 'kds_gateway_device_locator_token';

/**
 * The keys every bundle before the per-app split wrote, shared with the till. Read only by
 * `adoptLegacyDeviceCredential` below; never written.
 */
export const LEGACY_DEVICE_KEYS = {
  deviceId: 'gateway_device_id',
  credential: 'gateway_device_credential',
  tenantId: 'gateway_device_tenant_id',
  locatorToken: 'gateway_device_locator_token',
} as const;

export interface DeviceCredential {
  deviceId: string;
  credential: string;
  tenantId?: string;
  /** Only set when the owner approved in the cloud (a screen approved offline gets none). */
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

/**
 * Whose credential the legacy shared keys hold, as the gateway answers it (GET /api/pairing/self):
 *  - 'this-app': a kitchen screen's — this bundle may take it;
 *  - 'other-app': a till's, or an untyped older row — never taken;
 *  - 'revoked': the gateway refused the credential (its uniform 401) — dead for every app;
 *  - 'unknown': no answer that settles it (no network, an older gateway without the route).
 */
export type LegacyCredentialOwner = 'this-app' | 'other-app' | 'revoked' | 'unknown';

export type LegacyAdoption = 'adopted' | 'refused' | 'dropped' | 'kept' | 'nothing';

/** The pair under the legacy shared keys, or null when there is no complete pair there. */
export function readLegacyDeviceCredential(): DeviceCredential | null {
  try {
    const deviceId = localStorage.getItem(LEGACY_DEVICE_KEYS.deviceId);
    const credential = localStorage.getItem(LEGACY_DEVICE_KEYS.credential);
    if (!deviceId || !credential) return null;
    const tenantId = localStorage.getItem(LEGACY_DEVICE_KEYS.tenantId) || undefined;
    const locatorToken = localStorage.getItem(LEGACY_DEVICE_KEYS.locatorToken) || undefined;
    return {
      deviceId,
      credential,
      ...(tenantId ? { tenantId } : {}),
      ...(locatorToken ? { locatorToken } : {}),
    };
  } catch {
    return null;
  }
}

function removeLegacyKeys(): void {
  for (const key of Object.values(LEGACY_DEVICE_KEYS)) localStorage.removeItem(key);
}

/**
 * One-time move from the legacy shared keys to this app's own, run once on load before anything
 * reads the credential (main.tsx). The same rule as pos-web's, mirrored:
 *
 * The legacy keys hold whichever screen paired LAST in this browser, and nothing stored with them
 * says which kind that was. So the type is asked of the gateway, never guessed:
 *  - this screen already has its own credential: nothing is touched, the legacy keys stay for the
 *    till (they may be its credential, which it adopts on its own next load);
 *  - the gateway says the credential is a kitchen screen's: it is copied to this app's keys and
 *    the legacy keys are removed. Nobody else can need them: the till refuses a kitchen screen's
 *    credential by the same rule;
 *  - the gateway says it is a till's (or an untyped older row): it is NOT taken, and the legacy
 *    keys stay for the till. This screen shows the code screen and needs a new code;
 *  - the gateway refuses the credential: it is dead for both apps, so the legacy keys are removed;
 *  - no settling answer: nothing is taken or removed, and the next load asks again.
 * Never throws.
 */
export async function adoptLegacyDeviceCredential(
  identify: (legacy: DeviceCredential) => Promise<LegacyCredentialOwner>
): Promise<LegacyAdoption> {
  if (readDeviceCredential()) return 'nothing';
  const legacy = readLegacyDeviceCredential();
  if (!legacy) return 'nothing';
  let owner: LegacyCredentialOwner;
  try {
    owner = await identify(legacy);
  } catch {
    owner = 'unknown';
  }
  try {
    if (owner === 'this-app') {
      saveDeviceCredential(legacy);
      removeLegacyKeys();
      return 'adopted';
    }
    if (owner === 'revoked') {
      removeLegacyKeys();
      return 'dropped';
    }
  } catch {
    // Storage refused the write: nothing adopted, and the next load tries again.
    return 'kept';
  }
  return owner === 'other-app' ? 'refused' : 'kept';
}
