import type { FleetStatus, SubscriptionStatus, TechnicalStatus } from '@/types';

// The API speaks enum codes (ACTIVE, PAST_DUE, ...); operators read Serbian.
// Keep the codes on the wire and translate only at render time.

export const SUBSCRIPTION_STATUS_LABEL: Record<SubscriptionStatus, string> = {
  TRIAL: 'Probni period',
  ACTIVE: 'Aktivna',
  PAST_DUE: 'Kasni plaćanje',
  SUSPENDED: 'Suspendovana',
  EXPIRED: 'Istekla',
  CANCELLED: 'Otkazana',
};

export const TECHNICAL_STATUS_LABEL: Record<TechnicalStatus, string> = {
  ACTIVE: 'Aktivan',
  MAINTENANCE: 'Održavanje',
  LOCKED: 'Zaključan',
  DECOMMISSIONED: 'Ugašen',
};

export const FLEET_STATUS_LABEL: Record<FleetStatus, string> = {
  ONLINE: 'Na mreži',
  DEGRADED: 'Otežan rad',
  OFFLINE: 'Van mreže',
  UNKNOWN: 'Nepoznato',
  REVOKED: 'Opozvan',
};

// Module display names come from the module registry in English; keyed by the
// stable moduleKey so a registry rename never silently changes what's shown.
// Mirrors the Serbian names admin-web's Postavke > Moduli already uses.
export const MODULE_LABEL: Record<string, string> = {
  identity: 'Identitet i pristup',
  tenancy: 'Više klijenata (tenancy)',
  devices: 'Uređaji',
  modules: 'Upravljanje modulima',
  subscription: 'Pretplata i naplata',
  catalog: 'Meni i katalog',
  orders: 'Narudžbe',
  payments: 'Plaćanja',
  cash: 'Blagajna',
  receipts: 'Računi',
  production: 'Kuhinjska priprema',
  inventory: 'Zalihe',
  procurement: 'Nabavka',
  fiscalization: 'Fiskalizacija',
  analytics: 'Analitika i izvještaji',
  notifications: 'Obavijesti',
  audit: 'Revizijski trag',
  delivery: 'Dostava (Wolt/Glovo)',
};

export function moduleLabel(moduleKey: string, fallbackName?: string): string {
  return MODULE_LABEL[moduleKey] ?? fallbackName ?? moduleKey;
}

export function subscriptionStatusLabel(status: string | null | undefined): string {
  return (status && SUBSCRIPTION_STATUS_LABEL[status as SubscriptionStatus]) || status || '—';
}

export function technicalStatusLabel(status: string | null | undefined): string {
  return (status && TECHNICAL_STATUS_LABEL[status as TechnicalStatus]) || status || '—';
}

export function fleetStatusLabel(status: string | null | undefined): string {
  return (status && FLEET_STATUS_LABEL[status as FleetStatus]) || status || '—';
}
