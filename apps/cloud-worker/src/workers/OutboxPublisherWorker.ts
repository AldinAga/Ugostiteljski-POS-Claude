import { JobProcessor } from '../queue/index.js';
import { JOB_TYPES, QUEUE_NAMES } from '../config/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Outbox record that is published to the message bus.
 *
 * Phase 0: local placeholder shape. In later phases this will map to the
 * @pos/event-contracts `EventEnvelope` and the `@pos/contracts` ID types.
 */
export interface OutboxEvent {
  /** Outbox row id */
  outbox_id: string;
  /** Domain event type (e.g. 'order.created') */
  event_type: string;
  /** Serialized event payload */
  payload: Record<string, unknown>;
  /** Tenant the event belongs to */
  tenant_id: string;
  /** When the event was written to the outbox */
  created_at: string;
  /** ISO 8601 attempt window - only publish after this if set */
  available_after?: string;
}

export interface OutboxPublishResult {
  outbox_id: string;
  published: boolean;
  published_at: string;
}

/**
 * OutboxPublisherWorker
 *
 * Reads events from the transactional outbox and publishes them to the
 * message bus. Guarantees at-least-once delivery; duplicate keys / idempotent
 * publishing on the consumer side deduplicates retries.
 */
export class OutboxPublisherWorker extends JobProcessor<OutboxEvent, OutboxPublishResult> {
  readonly jobType = JOB_TYPES.OUTBOX_PUBLISH;
  readonly queueName = QUEUE_NAMES.OUTBOX_PUBLISHER;

  constructor(private readonly publishFn: (event: OutboxEvent) => Promise<void> = defaultPublish) {
    super();
  }

  override async onBeforeProcess(): Promise<void> {
    // Reserved for pre-flight checks (e.g. verifying the bus connection).
  }

  async process(payload: OutboxEvent, _metadata: JobMetadata): Promise<OutboxPublishResult> {
    // Honor delayed availability
    if (payload.available_after && new Date(payload.available_after) > new Date()) {
      throw new Error(`Outbox event ${payload.outbox_id} not available yet`);
    }

    await this.publishFn(payload);

    return {
      outbox_id: payload.outbox_id,
      published: true,
      published_at: new Date().toISOString(),
    };
  }
}

/**
 * Default publisher stub.
 * Phase 0: replace with a real bus client (Kafka / SQS / RabbitMQ) later.
 */
async function defaultPublish(_event: OutboxEvent): Promise<void> {
  // no-op in Phase 0 - wired to real transport in a later phase
  return Promise.resolve();
}
