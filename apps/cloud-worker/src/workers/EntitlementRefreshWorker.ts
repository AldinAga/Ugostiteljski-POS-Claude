import { JobProcessor } from '../queue/index.js';
import { JOB_TYPES, QUEUE_NAMES } from '../config/index.js';
import type { JobMetadata } from '../types/jobs.js';

export interface EntitlementRefreshPayload {
  tenant_id: string;
  /** Optional list of locations to refresh; all if omitted */
  location_ids?: string[];
  /** Force a full refresh regardless of cached entitlements */
  force?: boolean;
}

export interface EntitlementRefreshResult {
  tenant_id: string;
  locations_processed: number;
  entitlements_updated: number;
  refreshed_at: string;
}

/**
 * EntitlementRefreshWorker
 *
 * Recomputes and caches tenant entitlements (feature flags, plan limits,
 * license state). Runs on a schedule and in response to subscription or
 * plan-change events so the Gateway/edge always serves fresh entitlements.
 */
export class EntitlementRefreshWorker extends JobProcessor<
  EntitlementRefreshPayload,
  EntitlementRefreshResult
> {
  readonly jobType = JOB_TYPES.ENTITLEMENT_REFRESH;
  readonly queueName = QUEUE_NAMES.ENTITLEMENT_REFRESH;

  constructor(
    private readonly refreshFn: (
      payload: EntitlementRefreshPayload
    ) => Promise<number> = defaultRefresh
  ) {
    super();
  }

  override async onBeforeProcess(): Promise<void> {
    // Reserved for pre-flight checks (e.g. cache availability).
  }

  async process(
    payload: EntitlementRefreshPayload,
    _metadata: JobMetadata
  ): Promise<EntitlementRefreshResult> {
    const locationsProcessed =
      payload.location_ids?.length ?? 0;
    const entitlementsUpdated = await this.refreshFn(payload);

    return {
      tenant_id: payload.tenant_id,
      locations_processed: locationsProcessed,
      entitlements_updated: entitlementsUpdated,
      refreshed_at: new Date().toISOString(),
    };
  }
}

/**
 * Default refresh stub.
 * Phase 0: replace with a real entitlement service call later.
 */
async function defaultRefresh(_payload: EntitlementRefreshPayload): Promise<number> {
  // no-op in Phase 0 - wired to the entitlement service in a later phase
  return 0;
}
