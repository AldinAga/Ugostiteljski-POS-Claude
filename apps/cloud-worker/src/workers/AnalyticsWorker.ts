import { JobProcessor } from '../queue/index.js';
import { JOB_TYPES, QUEUE_NAMES } from '../config/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Analytics aggregation operation.
 */
export type AnalyticsOperation =
  | 'daily-sales'
  | 'top-products'
  | 'sales-overview'
  | 'category-sales';

export interface AnalyticsPayload {
  operation: AnalyticsOperation;
  /** Tenant owning the aggregated data */
  tenant_id: string;
  /** Optional location (site) scope; aggregates all locations if omitted */
  location_id?: string;
  /** Optional business date (YYYY-MM-DD) for daily rollups */
  period?: string;
  /** Aggregation window start (inclusive), ISO 8601 */
  from?: string;
  /** Aggregation window end (exclusive), ISO 8601 */
  to?: string;
  /** Force recompute even when a cached rollup is current */
  force?: boolean;
}

export interface AnalyticsResult {
  operation: AnalyticsOperation;
  tenant_id: string;
  status: 'aggregated' | 'skipped';
  /** Number of rollup rows written/updated */
  metrics_updated: number;
  aggregated_at: string;
}

const OPERATION_JOB_TYPE: Record<AnalyticsOperation, string> = {
  'daily-sales': JOB_TYPES.ANALYTICS_DAILY_SALES,
  'top-products': JOB_TYPES.ANALYTICS_TOP_PRODUCTS,
  'sales-overview': JOB_TYPES.ANALYTICS_SALES_OVERVIEW,
  'category-sales': JOB_TYPES.ANALYTICS_CATEGORY_SALES,
};

/**
 * AnalyticsWorker
 *
 * Recomputes read-model aggregates (daily sales, top products, category sales,
 * sales overview) from the transactional order data. Runs on a schedule and in
 * response to order/settlement events so the Owner mobile app and admin
 * dashboards always serve fresh KPIs without scanning raw orders at read time.
 */
export class AnalyticsWorker extends JobProcessor<AnalyticsPayload, AnalyticsResult> {
  readonly queueName = QUEUE_NAMES.ANALYTICS;

  get jobType(): string {
    return OPERATION_JOB_TYPE[this.payloadOperation];
  }

  private payloadOperation: AnalyticsOperation = 'sales-overview';

  constructor(
    private readonly aggregateFn: (payload: AnalyticsPayload) => Promise<number> = defaultAggregate
  ) {
    super();
  }

  override async onBeforeProcess(): Promise<void> {
    // Reserved for pre-flight checks (e.g. analytics read-model availability).
  }

  async process(payload: AnalyticsPayload, _metadata: JobMetadata): Promise<AnalyticsResult> {
    this.payloadOperation = payload.operation;
    const metricsUpdated = await this.aggregateFn(payload);

    return {
      operation: payload.operation,
      tenant_id: payload.tenant_id,
      status: metricsUpdated > 0 ? 'aggregated' : 'skipped',
      metrics_updated: metricsUpdated,
      aggregated_at: new Date().toISOString(),
    };
  }
}

/**
 * Default aggregation stub.
 * Phase 6: replace with a real analytics aggregator (SQL rollups into the
 * analytics read model) later.
 */
async function defaultAggregate(_payload: AnalyticsPayload): Promise<number> {
  // no-op in Phase 6 - wired to the analytics aggregation service in a later phase
  return 0;
}
