/** Phase 7 Central Admin domain types (control-plane, not restaurant ops). */

export type SubscriptionStatus =
  'TRIAL' | 'ACTIVE' | 'PAST_DUE' | 'SUSPENDED' | 'EXPIRED' | 'CANCELLED';

export type TechnicalStatus = 'ACTIVE' | 'MAINTENANCE' | 'LOCKED' | 'DECOMMISSIONED';

export type FleetStatus = 'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'UNKNOWN' | 'REVOKED';

export type DeviceType = 'GATEWAY' | 'POS' | 'KDS' | 'OWNER_MOBILE' | 'OTHER';

export type CentralAdminRole = 'super_admin' | 'support';

export interface Tenant {
  id: string;
  displayName: string;
  legalName: string;
  slug: string;
  taxIdentifier?: string | null;
  registrationNumber?: string | null;
  billingEmail?: string | null;
  primaryContactName?: string | null;
  primaryContactEmail?: string | null;
  primaryContactPhone?: string | null;
  subscriptionStatus: SubscriptionStatus;
  technicalStatus: TechnicalStatus;
  defaultTimezone: string;
  defaultCurrency: string;
  planId?: string | null;
  planName?: string | null;
  locationCount: number;
  deviceCount: number;
  validUntil?: string | null;
  createdAt: string;
  updatedAt: string;
  activatedAt?: string | null;
  suspendedAt?: string | null;
  cancelledAt?: string | null;
  version: number;
}

export interface Location {
  id: string;
  tenantId: string;
  tenantName?: string;
  displayName: string;
  code?: string | null;
  timezone: string;
  addressLine?: string | null;
  city?: string | null;
  /** Read out of the `locations.address` jsonb; null when the address has no country. */
  country?: string | null;
  technicalStatus: TechnicalStatus;
  gatewayStatus?: FleetStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Plan {
  id: string;
  name: string;
  slug: string;
  description?: string;
  priceMonthly: number;
  priceYearly: number;
  currency: string;
  isActive: boolean;
  isPublic: boolean;
  moduleKeys: string[];
  limits: {
    maxLocations?: number | null;
    maxPosDevices?: number | null;
    maxKdsDevices?: number | null;
    maxOwnerMobileUsers?: number | null;
  };
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Subscription {
  id: string;
  tenantId: string;
  tenantName?: string;
  planId: string;
  planName?: string;
  status: SubscriptionStatus;
  trialEndsAt?: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  validUntil: string;
  cancelAtPeriodEnd: boolean;
  billingMode: 'MANUAL' | 'PROVIDER';
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ModuleCatalogItem {
  key: string;
  name: string;
  description?: string;
  category: 'core' | 'commercial' | 'compliance' | 'integration';
  isCore: boolean;
  locationOverrideAllowed: boolean;
  dependencies: string[];
  commercialToggleAllowed: boolean;
}

export interface ModuleOverrideView {
  moduleKey: string;
  moduleName: string;
  planValue: boolean;
  tenantOverride: boolean | null;
  effective: boolean;
  dependencyState: 'OK' | 'BLOCKED' | 'FORCED_OFF';
  lastChangedBy?: string | null;
  lastChangedAt?: string | null;
  reason?: string | null;
}

export interface EntitlementRevisionSummary {
  id: string;
  tenantId: string;
  tenantName?: string;
  revision: number;
  status: SubscriptionStatus;
  validFrom: string;
  validUntil: string;
  issuedAt: string;
  keyId: string;
  moduleCount: number;
  ackStatus: 'PENDING' | 'ACKED' | 'STALE' | 'FAILED';
}

export interface Device {
  id: string;
  tenantId: string;
  tenantName?: string;
  locationId?: string | null;
  locationName?: string | null;
  type: DeviceType;
  displayName: string;
  status: FleetStatus;
  appVersion?: string | null;
  protocolVersion?: number | null;
  entitlementRevision?: number | null;
  lastHeartbeatAt?: string | null;
  connectedPos?: number | null;
  connectedKds?: number | null;
  createdAt: string;
  revokedAt?: string | null;
  /** ADR-0021 — which release channel this device pulls Site Gateway/POS/KDS updates from. */
  updateChannel?: DeviceUpdateChannel;
}

/** ADR-0021 staged rollout cohorts. */
export type DeviceUpdateChannel = 'internal' | 'pilot' | 'stable';

export interface HealthSummary {
  activeTenants: number;
  trialTenants: number;
  subscriptionsExpiring: number;
  expired: number;
  suspended: number;
  activeLocations: number;
  onlineGateways: number;
  offlineGateways: number;
  posDevices: number;
  kdsDevices: number;
  entitlementSyncFailures: number;
  criticalFleetWarnings: number;
}

export interface NotificationItem {
  id: string;
  tenantId?: string | null;
  tenantName?: string | null;
  channel: 'EMAIL' | 'IN_APP' | 'WEBHOOK';
  type: string;
  subject: string;
  status: 'QUEUED' | 'SENT' | 'FAILED' | 'CANCELLED';
  scheduledAt?: string | null;
  sentAt?: string | null;
  createdAt: string;
}

export interface SupportNote {
  id: string;
  tenantId: string;
  tenantName?: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface SupportTicket {
  id: string;
  tenantId: string;
  tenantName?: string;
  subject: string;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  createdAt: string;
  updatedAt: string;
}

export interface AuditEvent {
  id: string;
  actorId: string | null;
  /**
   * The `audit_logs.actor_type` DB enum, uppercased — see
   * apps/cloud-api/src/modules/central-admin/central-audit.service.ts. These are the
   * only actor kinds the table can record.
   */
  actorType: 'USER' | 'EMPLOYEE' | 'SYSTEM' | 'DEVICE' | 'INTEGRATION';
  /**
   * Always null from the real API: `audit_logs.actor_id` has no foreign key (the actor
   * may be a central admin, a tenant employee, a device or a worker), so there is
   * nothing to resolve a display name from and none is invented. The UI shows the id.
   */
  actorName?: string | null;
  tenantId?: string | null;
  tenantName?: string | null;
  locationId?: string | null;
  action: string;
  /** `audit_logs.resource_type` / `resource_id` — both nullable in the table. */
  entityType: string | null;
  entityId: string | null;
  reason?: string | null;
  ip?: string | null;
  createdAt: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface BillingEvent {
  id: string;
  tenantId: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface DemoTenant {
  id: string;
  name: string;
  slug: string;
  locationId: string | null;
  demoSeededAt: string | null;
  demoSeedVersion: number | null;
  createdAt: string;
}

export interface DemoCredentials {
  tenantId: string;
  name: string;
  locationId: string;
  ownerEmail: string;
  password: string;
  demoSeededAt: string;
  employees: Array<{ code: string; name: string; role: string; pin: string }>;
}
