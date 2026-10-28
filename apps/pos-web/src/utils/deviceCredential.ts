/**
 * Storage for the terminal's Site Gateway device credential.
 *
 * WHAT THIS IS
 * ------------
 * When the till's pairing request is approved, the gateway (apps/site-gateway/src/components/
 * device-pairing.ts) mints a 32-byte credential and hands the plaintext over EXACTLY ONCE.
 * The gateway keeps only its SHA-256 digest. Every later gateway request must carry
 * `X-Device-ID` + `X-Device-Credential` or it is refused with a uniform 401 by the default-deny
 * hook in apps/site-gateway/src/core/device-auth.ts.
 *
 * WHERE IT LIVES, AND WHY — a deliberate decision, not a default
 * -------------------------------------------------------------
 * `localStorage`. This is NOT "because the cloud JWT is already there" — it no longer is: the
 * cloud session now lives in an httpOnly cookie (see stores/auth.ts, which actively clears any
 * legacy `auth_token` left in localStorage by older bundles) and is never readable from page
 * JavaScript. The reasoning below is this module's own, independent of that history:
 *
 *   - The credential is LONG-LIVED where the JWT is not. It has no expiry: it dies only when an
 *     operator revokes the device (DevicePairingService.removeDevice NULLs credential_hash, so
 *     revocation is immediate and total). That makes durable storage a requirement, which rules
 *     out sessionStorage and in-memory state: a POS that demanded re-pairing after every reload,
 *     browser restart or PWA update would be a counter outage every time, and re-pairing needs a
 *     manager to mint a code. Losing the credential is a WORSE failure here than in a webapp
 *     where the user can just log in again.
 *
 *   - Against the threat that actually matters, the alternatives buy nothing. Anything reachable
 *     from page JavaScript (localStorage, IndexedDB, a non-HttpOnly cookie, a service-worker
 *     cache) falls to the same same-origin script execution. IndexedDB would only make the value
 *     less obvious, not less reachable — security theatre with extra async code in the request
 *     path. An HttpOnly cookie WOULD be genuinely stronger, but the gateway authenticates on
 *     headers, not cookies, and it is cross-origin from the terminal's own origin; adopting
 *     cookies would mean changing the gateway contract, which this terminal does not own.
 *
 *   - The blast radius is bounded and revocable. The credential authorises exactly one device
 *     against one on-premises gateway, and the gateway derives tenant/location from the DEVICE
 *     ROW, not from anything the client sends (see resolveTenantScope) — a stolen credential
 *     cannot be pointed at another tenant. Revocation is a single operator action at the site.
 *
 *   - It is a SHARED COUNTER TERMINAL, which cuts both ways and is worth naming. Every cashier on
 *     the shift shares this credential, so it is not, and must never be treated as, a personal
 *     identity — the cashier's identity is the PIN session, and the two are kept separate on
 *     purpose (see `clear()` below). But it also means the realistic attacker is someone with
 *     physical access to an unlocked till, and no browser storage API defends against that. The
 *     controls for that threat are kiosk lockdown and physical security, not this module.
 *
 * RESIDUAL RISK, accepted and recorded: an XSS in pos-web exfiltrates this credential and the
 * attacker can drive the gateway as this terminal until it is revoked. Mitigating that means
 * removing the XSS, not moving the secret one drawer over.
 */

/**
 * Deliberately namespaced away from the `auth_*` keys — different lifetime, different owner — and
 * prefixed `pos_` because the till is not alone on its origin. Behind the site gateway the till
 * (`/kasa/`) and the kitchen screen (`/kuhinja/`) are served from the SAME origin, and
 * localStorage is per origin, not per path. With one shared set of keys, pairing a kitchen screen
 * in the browser that already held a till overwrote the till's credential: the till then spoke to
 * the cloud as the kitchen screen and was refused everything a kitchen screen may not do (403),
 * while the kitchen screen could be handed the till's. kds-web uses the same names with `kds_`.
 */
const DEVICE_ID_KEY = 'pos_gateway_device_id';
const DEVICE_CREDENTIAL_KEY = 'pos_gateway_device_credential';
/** The tenant of the gateway device row, kept at pairing: see utils/tenant.ts. */
const DEVICE_TENANT_KEY = 'pos_gateway_device_tenant_id';
/** What the cloud start page uses to find this gateway again (see utils/startPage.ts). */
const DEVICE_LOCATOR_KEY = 'pos_gateway_device_locator_token';

/**
 * The keys every bundle before the per-app split wrote, shared by the till and the kitchen screen.
 * Read only by `adoptLegacyDeviceCredential` below; never written.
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
  /** Absent for a pairing stored by an older bundle. */
  tenantId?: string;
  /** Only set when the owner approved in the cloud (a till approved offline gets none). */
  locatorToken?: string;
}

/**
 * Reads the stored pair, or null when the terminal is not paired. A half-written pair (only one
 * of the two keys present) counts as NOT paired: sending one header without the other produces
 * the same 401 as sending neither, so treating it as paired would only hide the real problem
 * behind a redirect loop.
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
    // localStorage can throw in a locked-down/private-mode browser. An unreadable store is an
    // unpaired terminal, which sends the cashier to the pairing screen rather than crashing.
    return null;
  }
}

export function saveDeviceCredential(value: DeviceCredential): void {
  localStorage.setItem(DEVICE_ID_KEY, value.deviceId);
  localStorage.setItem(DEVICE_CREDENTIAL_KEY, value.credential);
  // Always written (or removed): a re-pairing must never keep the previous restaurant's tenant.
  if (value.tenantId) localStorage.setItem(DEVICE_TENANT_KEY, value.tenantId);
  else localStorage.removeItem(DEVICE_TENANT_KEY);
  if (value.locatorToken) localStorage.setItem(DEVICE_LOCATOR_KEY, value.locatorToken);
  else localStorage.removeItem(DEVICE_LOCATOR_KEY);
}

/**
 * Drops the credential. Called on a gateway 401 (revoked / re-provisioned gateway) and by an
 * explicit operator un-pair.
 *
 * NOT called on cashier sign-out. The credential is the TERMINAL's identity and the PIN session
 * is the CASHIER's; clearing this at end of shift would force a manager-assisted re-pair every
 * morning for no security gain — the next cashier is standing at the same physical till.
 */
export function clearDeviceCredential(): void {
  try {
    localStorage.removeItem(DEVICE_ID_KEY);
    localStorage.removeItem(DEVICE_CREDENTIAL_KEY);
    localStorage.removeItem(DEVICE_TENANT_KEY);
    localStorage.removeItem(DEVICE_LOCATOR_KEY);
  } catch {
    // Nothing useful to do: the redirect to /pairing below still happens.
  }
}

export function hasDeviceCredential(): boolean {
  return readDeviceCredential() !== null;
}

/**
 * Whose credential the legacy shared keys hold, as the gateway answers it (GET /api/pairing/self):
 *  - 'this-app': a till's — this bundle may take it;
 *  - 'other-app': a kitchen screen's, or an untyped older row — never taken;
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
 * reads the credential (main.tsx).
 *
 * THE RULE. The legacy keys hold whichever screen paired LAST in this browser, and nothing stored
 * with them says which kind that was. So the type is asked of the gateway, never guessed:
 *  - this app already has its own credential: nothing is touched, the legacy keys stay for the
 *    other app (they may be its credential, which it adopts on its own next load);
 *  - the gateway says the credential is a till's: it is copied to this app's keys and the legacy
 *    keys are removed. Nobody else can need them: the kitchen screen refuses a till's credential
 *    by the same rule;
 *  - the gateway says it is a kitchen screen's (or an untyped older row): it is NOT taken, and the
 *    legacy keys stay for the kitchen screen. This till shows the code screen and needs a new code;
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
