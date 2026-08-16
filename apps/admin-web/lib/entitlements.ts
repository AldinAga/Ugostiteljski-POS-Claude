import { useAuthStore } from '@/stores/auth-store';
import type { Entitlement } from '@/types';

export function useEntitlement(module: string, feature: string): boolean {
  const { user } = useAuthStore();

  if (!user) return false;

  // Admin users have access to everything
  if (user.role === 'admin' || user.permissions.includes('*')) {
    return true;
  }

  // Check specific permission
  const permission = `${module}.${feature}`;
  return user.permissions.includes(permission);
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