/**
 * Domain Event Envelope
 *
 * Standard wrapper for all domain events in the system.
 * Provides metadata for event sourcing, tracing, and replay.
 */

import {
  EventId,
  TenantId,
  LocationId,
  CorrelationId,
  AggregateId,
} from '@pos/contracts';

/**
 * Schema version for event envelope format
 */
export const EVENT_ENVELOPE_SCHEMA_VERSION = '1.0.0';

/**
 * Standard event envelope for all domain events
 */
export interface EventEnvelope<T = unknown> {
  /** Unique event identifier (UUIDv7) */
  readonly event_id: EventId;

  /** Event type in format: 'entity.action' (e.g., 'order.created', 'payment.completed') */
  readonly event_type: string;

  /** Schema version for the event payload */
  readonly schema_version: string;

  /** Tenant that owns this event */
  readonly tenant_id: TenantId;

  /** Location where event occurred (optional, some events are tenant-level) */
  readonly location_id: LocationId | null;

  /** ID of the aggregate that emitted this event */
  readonly aggregate_id: AggregateId;

  /** Type of the aggregate (e.g., 'order', 'payment', 'shift') */
  readonly aggregate_type: string;

  /** When the event occurred (ISO 8601 UTC) */
  readonly occurred_at: string;

  /** Correlation ID for distributed tracing */
  readonly correlation_id: CorrelationId;

  /** ID of the event that caused this event (for event chains) */
  readonly causation_id: EventId | null;

  /** Event-specific payload */
  readonly payload: T;

  /** Event metadata (optional) */
  readonly metadata?: EventMetadata;
}

/**
 * Optional metadata for events
 */
export interface EventMetadata {
  /** User who triggered the event */
  readonly user_id?: string;

  /** Device that triggered the event */
  readonly device_id?: string;

  /** Version of the aggregate after this event */
  readonly aggregate_version?: number;

  /** Custom key-value pairs */
  readonly [key: string]: unknown;
}

/**
 * Creates an event envelope
 */
export function createEventEnvelope<T>(params: {
  event_id: EventId;
  event_type: string;
  tenant_id: TenantId;
  location_id: LocationId | null;
  aggregate_id: AggregateId;
  aggregate_type: string;
  occurred_at: string;
  correlation_id: CorrelationId;
  causation_id?: EventId | null;
  payload: T;
  metadata?: EventMetadata;
}): EventEnvelope<T> {
  return Object.freeze({
    event_id: params.event_id,
    event_type: params.event_type,
    schema_version: EVENT_ENVELOPE_SCHEMA_VERSION,
    tenant_id: params.tenant_id,
    location_id: params.location_id,
    aggregate_id: params.aggregate_id,
    aggregate_type: params.aggregate_type,
    occurred_at: params.occurred_at,
    correlation_id: params.correlation_id,
    causation_id: params.causation_id ?? null,
    payload: Object.freeze(params.payload) as T,
    metadata: params.metadata ? Object.freeze(params.metadata) : undefined,
  });
}

/**
 * Parses an event type into entity and action
 */
export function parseEventType(
  eventType: string
): { entity: string; action: string } | null {
  const parts = eventType.split('.');
  if (parts.length !== 2) {
    return null;
  }
  return { entity: parts[0], action: parts[1] };
}

/**
 * Creates an event type string
 */
export function createEventType(entity: string, action: string): string {
  return `${entity}.${action}`;
}

/**
 * Validates an event envelope has all required fields
 */
export function validateEventEnvelope(envelope: unknown): string | null {
  if (!envelope || typeof envelope !== 'object') {
    return 'Envelope must be an object';
  }

  const e = envelope as Partial<EventEnvelope>;

  if (!e.event_id) return 'Missing event_id';
  if (!e.event_type) return 'Missing event_type';
  if (!e.schema_version) return 'Missing schema_version';
  if (!e.tenant_id) return 'Missing tenant_id';
  if (!e.aggregate_id) return 'Missing aggregate_id';
  if (!e.aggregate_type) return 'Missing aggregate_type';
  if (!e.occurred_at) return 'Missing occurred_at';
  if (!e.correlation_id) return 'Missing correlation_id';

  // Validate event_type format
  if (!parseEventType(e.event_type)) {
    return 'Invalid event_type format (expected: entity.action)';
  }

  // Validate occurred_at is ISO 8601
  if (isNaN(Date.parse(e.occurred_at))) {
    return 'Invalid occurred_at format (expected: ISO 8601)';
  }

  return null;
}
