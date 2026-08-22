import { useAuthStore } from '@/stores/auth-store';
import { hasPermission } from '@/lib/permissions';
import type { Entitlement } from '@/types';

/**
 * Permission check by `module.feature` key. There is no role-name bypass:
 * cloud-api never tells the client a role name (see User.role in
 * stores/auth-store.ts), and owner/admin system roles are already expanded
 * into the full explicit key list by RbacService before GET /auth/me returns.
 */
export function useEntitlement(module: string, feature: string): boolean {
  return useAuthStore((state) => hasPermission(state.user?.permissions, `${module}.${feature}`));
}

export function checkEntitlements(
  entitlements: Entitlement[],
  module: string,
  feature: string
): boolean {
  const entitlement = entitlements.find(
    (e) => e.module === module && e.feature === feature
  );
  return entitlement?.enabled ?? false;
}

export function getEntitlementLimit(
  entitlements: Entitlement[],
  module: string,
  feature: string
): number | undefined {
  const entitlement = entitlements.find(
    (e) => e.module === module && e.feature === feature
  );
  return entitlement?.limit;
}