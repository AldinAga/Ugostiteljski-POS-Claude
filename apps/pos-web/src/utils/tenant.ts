import { config } from '@/utils/config';
import { readDeviceCredential } from '@/utils/deviceCredential';

/**
 * The restaurant this terminal works for.
 *
 * It is the tenant of the Site Gateway device the terminal was PAIRED with (stored at pairing,
 * from the gateway's own device row), not a value baked into the build: a build-time tenant put
 * every real restaurant's cashier into whichever tenant the image was built for (the demo one
 * on staging). The build value is used ONLY when no device credential exists at all (an
 * unpaired dev build). A credential saved by an older bundle has no tenant; the pairing store
 * drops such a pairing at start-up so the terminal is re-paired.
 */
export function getActiveTenantId(): string {
  const credential = readDeviceCredential();
  // A paired terminal NEVER falls back to the build value: a pairing without a tenant (older
  // bundle) has none, which refuses cleanly instead of silently working in another restaurant.
  if (credential) return credential.tenantId ?? '';
  return config.tenant.defaultTenantId || '';
}
