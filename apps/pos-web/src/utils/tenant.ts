import { config } from '@/utils/config';
import { readDeviceCredential } from '@/utils/deviceCredential';

/**
 * The restaurant this terminal works for.
 *
 * It is the tenant of the Site Gateway device the terminal was PAIRED with (stored at pairing,
 * from the gateway's own device row), not a value baked into the build: a build-time tenant put
 * every real restaurant's cashier into whichever tenant the image was built for (the demo one
 * on staging). The build value remains only as the fallback for an UNPAIRED dev build, and for
 * a pairing stored by an older bundle that did not keep the tenant (re-pairing fixes it).
 */
export function getActiveTenantId(): string {
  return readDeviceCredential()?.tenantId || config.tenant.defaultTenantId || '';
}
