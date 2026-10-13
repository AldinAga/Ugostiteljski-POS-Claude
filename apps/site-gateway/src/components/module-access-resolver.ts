import type { AccessDecision } from '@platform/licensing';
import type { Config } from '../config/index.js';
import type { LicenceSnapshot } from '../licensing/licence-manager.js';

export interface ResolveParams {
  tenantId: string;
  locationId?: string;
  moduleKey: string;
  /** The action within the module; matters only for an expired safe_mode licence. */
  action?: string;
  userId?: string;
  deviceId?: string;
}

export interface ModuleAccessResult {
  enabled: boolean;
  reason?: string;
  config?: Record<string, unknown>;
}

/** What the resolver needs from the licence: the SDK decision and the verified licence. */
export interface LicenceDecider {
  decide(module: string, action?: string): AccessDecision;
  evaluate(): LicenceSnapshot;
}

/**
 * ModuleAccessResolver — projects the verified Centralni admin licence into per-module access,
 * through the SDK's access resolver (createAccessResolver), so business modules never see
 * licence crypto. The reason codes are the gateway's existing ones.
 *
 * The licence says what was BOUGHT; a restaurant's own module switches (cloud-api
 * tenant_module_settings) are a layer above it and are enforced in cloud-api, not here.
 */
export class ModuleAccessResolver {
  constructor(
    private readonly config: Config,
    private readonly licence: LicenceDecider
  ) {}

  resolve(params: ResolveParams): ModuleAccessResult {
    const decision = this.licence.decide(params.moduleKey, params.action ?? 'use');
    if (decision.allowed) {
      const snapshot = this.licence.evaluate();
      return { enabled: true, config: { limits: snapshot.limits } };
    }
    switch (decision.reason) {
      case 'module_not_licensed':
        return { enabled: false, reason: 'MODULE_DISABLED_BY_CENTRAL' };
      case 'expired_hard_lock':
      case 'safe_mode_blocked': {
        const snapshot = this.licence.evaluate();
        return {
          enabled: false,
          reason:
            snapshot.subscriptionStatus === 'suspended'
              ? 'ENTITLEMENT_SUSPENDED'
              : 'ENTITLEMENT_EXPIRED',
        };
      }
      default: {
        const snapshot = this.licence.evaluate();
        if (snapshot.revoked) return { enabled: false, reason: 'INSTALLATION_REVOKED' };
        if (snapshot.reason === 'clock_rollback')
          return { enabled: false, reason: 'CLOCK_TAMPER_SUSPECTED' };
        return { enabled: false, reason: 'NO_VALID_ENTITLEMENT' };
      }
    }
  }

  isEnabled(moduleKey: string, tenantId?: string): boolean {
    return this.resolve({
      tenantId: tenantId ?? this.config.TENANT_ID ?? '',
      moduleKey,
    }).enabled;
  }
}
