import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import { EntitlementCacheService, type EntitlementCacheResult } from './entitlement-cache.js';

export interface HardLockConfig {
  allowlistedActions: string[];
}

export interface HardLockState {
  isLocked: boolean;
  reason: string;
  reasonCode?: string;
  allowlistedActions: string[];
  snapshot?: EntitlementCacheResult;
  clockTamperSuspected?: boolean;
}

const DEFAULT_ALLOWLIST = [
  'close_order',
  'print_receipt',
  'login',
  'logout',
  'refresh_entitlement',
  'subscription_status',
  'health',
];

/**
 * Hard Lock Manager
 *
 * Offline-first hard-lock:
 * - Expired / revoked / missing entitlement → lock business writes
 * - Clock tamper suspicion → lock until online re-verification
 * - Allowlisted reactivation/diagnostic actions still permitted
 * - Reads remain allowed
 */
export class HardLockManager {
  private config: Config;
  private entitlementCache: EntitlementCacheService;
  private logger: Logger;
  private hardLockConfig: HardLockConfig;
  private lastCloudReachable = true;
  private lastCloudCheckAt = 0;
  private lastStateEvalAt = 0;
  private cloudCheckInterval = 60_000;
  private stateCacheTtl = 5_000;
  private cachedHardLockState: HardLockState | null = null;

  constructor(config: Config, entitlementCache: EntitlementCacheService, logger: Logger) {
    this.config = config;
    this.entitlementCache = entitlementCache;
    this.logger = logger;

    const allowlist = (config.ENTITLEMENT_HARD_LOCK_ACTIONS ?? DEFAULT_ALLOWLIST.join(','))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    this.hardLockConfig = {
      allowlistedActions: allowlist.length > 0 ? allowlist : DEFAULT_ALLOWLIST,
    };
  }

  async checkCloudReachable(): Promise<boolean> {
    if (!this.config.CLOUD_API_URL) {
      return false;
    }

    // cloud-api's real health routes (health.controller.ts): /health/live
    // and /health/ready, both under its global api/v1 prefix -- a bare
    // /health or /live 404s regardless of prefix, which is what this used
    // to request, so checkCloudReachable() could never actually return
    // true even when cloud-api was up.
    try {
      const response = await fetch(`${this.config.cloudApiBaseUrl}/health/live`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      try {
        const response = await fetch(`${this.config.cloudApiBaseUrl}/health/ready`, {
          method: 'GET',
          signal: AbortSignal.timeout(3000),
        });
        return response.ok;
      } catch {
        return false;
      }
    }
  }

  async getHardLockState(): Promise<HardLockState> {
    const now = Date.now();

    if (this.cachedHardLockState && now - this.lastStateEvalAt < this.stateCacheTtl) {
      return this.cachedHardLockState;
    }

    this.lastStateEvalAt = now;

    if (now - this.lastCloudCheckAt > this.cloudCheckInterval) {
      this.lastCloudReachable = await this.checkCloudReachable();
      this.lastCloudCheckAt = now;
    }

    const tenantId = this.config.TENANT_ID;
    if (!tenantId) {
      // Development without tenant: do not hard-lock
      this.cachedHardLockState = {
        isLocked: false,
        reason: 'No tenant configured',
        reasonCode: 'NO_TENANT',
        allowlistedActions: this.hardLockConfig.allowlistedActions,
      };
      return this.cachedHardLockState;
    }

    const clockTamper = this.entitlementCache.isClockTamperSuspected();
    const snapshot = this.entitlementCache.getActiveSnapshot(tenantId);
    const trustedNow = this.entitlementCache.getTrustedNow().toISOString();

    let isLocked = false;
    let reason = 'OK';
    let reasonCode = 'OK';

    if (clockTamper) {
      isLocked = true;
      reason = 'Local clock rollback suspected; online re-verification required';
      reasonCode = 'CLOCK_TAMPER_SUSPECTED';
    } else if (!snapshot.snapshot) {
      // No valid active snapshot
      if (snapshot.error === 'CLOCK_TAMPER_SUSPECTED') {
        isLocked = true;
        reason = 'Clock tamper suspected';
        reasonCode = 'CLOCK_TAMPER_SUSPECTED';
      } else if (!this.lastCloudReachable) {
        isLocked = true;
        reason = 'No valid entitlement snapshot and cloud unreachable';
        reasonCode = 'ENTITLEMENT_MISSING_OFFLINE';
      } else {
        // Cloud reachable — grace: still lock business until we have a snapshot,
        // but reason reflects that refresh may fix it.
        isLocked = true;
        reason = 'No valid entitlement snapshot';
        reasonCode = 'ENTITLEMENT_MISSING';
      }
    } else {
      const s = snapshot.snapshot;
      if (s.status === 'suspended') {
        isLocked = true;
        reason = 'Subscription suspended';
        reasonCode = 'ENTITLEMENT_SUSPENDED';
      } else if (s.status === 'expired' || s.valid_until <= trustedNow) {
        isLocked = true;
        reason = 'Entitlement expired';
        reasonCode = 'ENTITLEMENT_EXPIRED';
      } else if (s.status !== 'active' && s.status !== 'trial') {
        isLocked = true;
        reason = `Entitlement status is ${s.status}`;
        reasonCode = 'ENTITLEMENT_INACTIVE';
      }
    }

    this.cachedHardLockState = {
      isLocked,
      reason,
      reasonCode,
      allowlistedActions: this.hardLockConfig.allowlistedActions,
      snapshot,
      clockTamperSuspected: clockTamper,
    };

    if (isLocked) {
      this.logger.warn({ reason, reasonCode, tenantId }, 'Hard lock active');
    }

    return this.cachedHardLockState;
  }

  isActionAllowed(action: string): boolean {
    const normalized = action.toLowerCase().replace(/-/g, '_');
    return this.hardLockConfig.allowlistedActions.some(
      (a) => a.toLowerCase().replace(/-/g, '_') === normalized
    );
  }

  async hardLockMiddleware(
    request: {
      method?: string;
      url?: string;
      headers?: Record<string, unknown>;
      body?: { action?: string };
      routeOptions?: { url?: string };
    },
    reply: {
      code: (n: number) => { send: (body: unknown) => void };
      sent?: boolean;
    }
  ): Promise<void> {
    const method = request.method?.toUpperCase() ?? 'GET';
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      return;
    }

    const url = request.url ?? '';
    if (
      url.startsWith('/live') ||
      url.startsWith('/ready') ||
      url.startsWith('/health') ||
      url.startsWith('/build-info') ||
      url.startsWith('/metrics') ||
      url.includes('/entitlement/refresh') ||
      url.includes('/hard-lock') ||
      url.includes('/pairing') ||
      // Linking to the cloud is how a locked gateway gets an identity and a licence at all;
      // locking it out would make the lock permanent. The route itself is admin-token only.
      url.split('?')[0] === '/api/cloud-link'
    ) {
      return;
    }

    const state = await this.getHardLockState();
    if (!state.isLocked) {
      return;
    }

    const action =
      (request.headers?.['x-action'] as string | undefined) ??
      request.body?.action ??
      this.deriveActionFromRoute(request.routeOptions?.url ?? url, method);

    if (this.isActionAllowed(action)) {
      return;
    }

    reply.code(423).send({
      error: 'Locked',
      message: 'Gateway is in hard-lock mode. Only allowlisted actions permitted.',
      reason: state.reason,
      reasonCode: state.reasonCode,
      allowlistedActions: state.allowlistedActions,
      requestedAction: action,
      retryAfter: 60,
    });
  }

  private deriveActionFromRoute(route: string, method: string): string {
    const pathOnly = route.split('?')[0] ?? route;
    const parts = pathOnly.replace(/^\//, '').split('/').filter(Boolean);
    // Skip api prefix
    const resource = parts[0] === 'api' ? (parts[1] ?? 'unknown') : (parts[0] ?? 'unknown');

    const methodMap: Record<string, string> = {
      POST: 'create',
      PUT: 'update',
      PATCH: 'update',
      DELETE: 'delete',
    };

    const verb = methodMap[method] ?? 'write';
    return `${verb}_${resource}`;
  }

  async forceRefresh(): Promise<HardLockState> {
    this.cachedHardLockState = null;
    this.lastStateEvalAt = 0;
    this.lastCloudCheckAt = 0;
    this.lastCloudReachable = await this.checkCloudReachable();
    this.lastCloudCheckAt = Date.now();
    return this.getHardLockState();
  }

  async getStatus(): Promise<{
    isLocked: boolean;
    reason: string;
    reasonCode?: string;
    lastCloudCheck: string;
    cloudReachable: boolean;
    clockTamperSuspected: boolean;
    lastTrustedCentralTime: string | null;
    lastActivatedRevision: number;
    entitlement: EntitlementCacheResult | null;
  }> {
    const state = await this.getHardLockState();
    return {
      isLocked: state.isLocked,
      reason: state.reason,
      reasonCode: state.reasonCode,
      lastCloudCheck: new Date(this.lastCloudCheckAt).toISOString(),
      cloudReachable: this.lastCloudReachable,
      clockTamperSuspected: state.clockTamperSuspected ?? false,
      lastTrustedCentralTime: this.entitlementCache.getLastTrustedCentralTime(),
      lastActivatedRevision: this.entitlementCache.getLastActivatedRevision(),
      entitlement: state.snapshot ?? null,
    };
  }
}
