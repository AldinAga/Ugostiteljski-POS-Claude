// GET /modules and GET /modules/:moduleKey/audit (permission tenancy.modules.manage).

export type ModuleEffectiveReason =
  | 'not_in_licence'
  | 'dependency_not_in_licence'
  | 'disabled_by_tenant'
  | 'dependency_disabled_by_tenant';

export interface TenantModuleState {
  key: string;
  name: string;
  /** Always null today; do not render. */
  description: string | null;
  /** Always null today; do not render. */
  category: string | null;
  surfaces: string[];
  tenantToggleAllowed: boolean;
  effectiveState: boolean | string;
  effectiveReason: ModuleEffectiveReason | null;
  entitlement: { allowed: boolean; licenceState: string | null };
  centralLock: { locked: boolean; reason: string | null; dependency: string | null };
  /** null = no tenant_module_settings row. */
  localEnabled: boolean | null;
  localReason: string | null;
  dependenciesSatisfied: boolean;
  activeLocationIds: string[];
  /** Describes only the tenant's own change; null after a central licence change. */
  lastChangedAt: string | null;
  lastChangedSource: string | null;
}

export interface TenantModulesResponse {
  data: TenantModuleState[];
}

/** One audit_logs row; the module key and new setting live in `after`. */
export interface ModuleAuditEntry {
  id: string;
  actorType: string;
  actorId: string | null;
  action: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
}

export interface ModuleAuditResponse {
  data: ModuleAuditEntry[];
  total: number;
  limit: number;
  offset: number;
}
