import { JobProcessor } from '../queue/index.js';
import { JOB_TYPES, QUEUE_NAMES } from '../config/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Sync operation target.
 */
export type SyncOperation = 'tenant' | 'menu' | 'products';

export interface SyncPayload {
  operation: SyncOperation;
  /** Identifier of the entity to sync */
  entity_id: string;
  /** Tenant owning the entity */
  tenant_id: string;
  /** Last sync cursor / version to synchronize from */
  cursor?: string;
  /** ISO 8601 timestamp from which to sync changes */
  since?: string;
}

export interface SyncResult {
  operation: SyncOperation;
  entity_id: string;
  status: 'synced' | 'skipped';
  records_synced: number;
  synced_at: string;
}

const OPERATION_JOB_TYPE: Record<SyncOperation, string> = {
  tenant: JOB_TYPES.SYNC_TENANT,
  menu: JOB_TYPES.SYNC_MENU,
  products: JOB_TYPES.SYNC_PRODUCTS,
};

/**
 * SyncWorker
 *
 * Synchronizes local/cloud state with the site Gateway. Fetches incremental
 * changes and applies them to the cloud store. Used to reconcile offline
 * terminals (POS, KDS) with the central backend.
 */
export class SyncWorker extends JobProcessor<SyncPayload, SyncResult> {
  readonly queueName = QUEUE_NAMES.SYNC;

  get jobType(): string {
    return OPERATION_JOB_TYPE[this.payloadOp];
  }

  private payloadOp: SyncOperation = 'tenant';

  constructor(private readonly syncFn: (payload: SyncPayload) => Promise<number> = defaultSync) {
    super();
  }

  override async onBeforeProcess(): Promise<void> {
    // Reserved for pre-flight checks (e.g. Gateway reachability).
  }

  async process(payload: SyncPayload, _metadata: JobMetadata): Promise<SyncResult> {
    this.payloadOp = payload.operation;
    const recordsSynced = await this.syncFn(payload);

    return {
      operation: payload.operation,
      entity_id: payload.entity_id,
      status: recordsSynced > 0 ? 'synced' : 'skipped',
      records_synced: recordsSynced,
      synced_at: new Date().toISOString(),
    };
  }
}

/**
 * Default sync stub.
 * Phase 0: replace with a real Gateway API client later.
 */
async function defaultSync(_payload: SyncPayload): Promise<number> {
  // no-op in Phase 0 - wired to the Gateway client in a later phase
  return 0;
}
