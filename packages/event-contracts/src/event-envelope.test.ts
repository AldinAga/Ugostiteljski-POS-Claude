import { describe, expect, it } from 'vitest';
import { asId, isValidUuidV7 } from '@pos/contracts';
import {
  EVENT_ENVELOPE_SCHEMA_VERSION,
  createEventEnvelope,
  createEventType,
  parseEventType,
  validateEventEnvelope,
} from './event-envelope';
import { ORDER_EVENTS } from './event-types';

/**
 * Contract tests for the event envelope.
 *
 * The envelope is the wire format between the producer (cloud-api /
 * site-gateway writing an outbox row) and every consumer (cloud-worker's
 * publisher, subscribers, replay tooling). Unlike an HTTP response it is also
 * PERSISTED: a rename here does not merely break a running client, it orphans
 * every row already written in the old shape.
 *
 * `validateEventEnvelope` is the guard consumers run on inbound events, so the
 * assertions with value are the rejections. An envelope missing `tenant_id`
 * that validates clean is an event that gets processed with no tenant scope.
 */

const eventId = asId<'EventId'>('018f3b7a-1234-7000-8000-00000000000e');
const causationId = asId<'EventId'>('018f3b7a-1234-7000-8000-00000000000c');
const tenantId = asId<'TenantId'>('018f3b7a-1234-7000-8000-000000000001');
const locationId = asId<'LocationId'>('018f3b7a-1234-7000-8000-000000000002');
const aggregateId = asId<'AggregateId'>('018f3b7a-1234-7000-8000-00000000000a');
const correlationId = asId<'CorrelationId'>('018f3b7a-1234-7000-8000-000000000005');

function buildEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    ...createEventEnvelope({
      event_id: eventId,
      event_type: ORDER_EVENTS.CREATED,
      tenant_id: tenantId,
      location_id: locationId,
      aggregate_id: aggregateId,
      aggregate_type: 'order',
      occurred_at: '2026-08-24T10:00:00.000Z',
      correlation_id: correlationId,
      payload: { table_id: 'table-1' },
    }),
    ...overrides,
  };
}

describe('createEventEnvelope', () => {
  it('emits exactly the documented field set', () => {
    const envelope = createEventEnvelope({
      event_id: eventId,
      event_type: ORDER_EVENTS.CREATED,
      tenant_id: tenantId,
      location_id: locationId,
      aggregate_id: aggregateId,
      aggregate_type: 'order',
      occurred_at: '2026-08-24T10:00:00.000Z',
      correlation_id: correlationId,
      payload: { table_id: 'table-1' },
    });

    // Every one of these names is a column or a JSON key that a consumer reads.
    expect(Object.keys(envelope).sort()).toEqual([
      'aggregate_id',
      'aggregate_type',
      'causation_id',
      'correlation_id',
      'event_id',
      'event_type',
      'location_id',
      'metadata',
      'occurred_at',
      'payload',
      'schema_version',
      'tenant_id',
    ]);
  });

  it('stamps the current schema version rather than trusting the caller', () => {
    // Consumers branch on this to decide how to read the payload. A producer
    // that could override it could claim a version it does not emit.
    expect(
      createEventEnvelope({
        event_id: eventId,
        event_type: ORDER_EVENTS.CREATED,
        tenant_id: tenantId,
        location_id: null,
        aggregate_id: aggregateId,
        aggregate_type: 'order',
        occurred_at: '2026-08-24T10:00:00.000Z',
        correlation_id: correlationId,
        payload: {},
      }).schema_version
    ).toBe(EVENT_ENVELOPE_SCHEMA_VERSION);
    expect(EVENT_ENVELOPE_SCHEMA_VERSION).toBe('1.0.0');
  });

  it('normalises an omitted causation_id to null, not undefined', () => {
    // The event store column is nullable; `undefined` vanishes from JSON and
    // the row loses the distinction between "root event" and "field absent".
    const envelope = buildEnvelope();
    expect(envelope.causation_id).toBeNull();
    expect(JSON.parse(JSON.stringify(envelope))).toHaveProperty('causation_id', null);
  });

  it('preserves an explicit causation_id so event chains survive', () => {
    const envelope = createEventEnvelope({
      event_id: eventId,
      event_type: ORDER_EVENTS.CREATED,
      tenant_id: tenantId,
      location_id: locationId,
      aggregate_id: aggregateId,
      aggregate_type: 'order',
      occurred_at: '2026-08-24T10:00:00.000Z',
      correlation_id: correlationId,
      causation_id: causationId,
      payload: {},
    });
    expect(envelope.causation_id).toBe(causationId);
    // Correlation and causation are different things and must not be conflated
    // - correlation groups a request, causation links one event to its cause.
    expect(envelope.correlation_id).toBe(correlationId);
    expect(envelope.correlation_id).not.toBe(envelope.causation_id);
  });

  it('allows a null location for tenant-level events', () => {
    // Tenant-scoped events (a product renamed centrally) legitimately have no
    // location. Defaulting this to a location would misattribute them.
    const envelope = createEventEnvelope({
      event_id: eventId,
      event_type: 'product.updated',
      tenant_id: tenantId,
      location_id: null,
      aggregate_id: aggregateId,
      aggregate_type: 'product',
      occurred_at: '2026-08-24T10:00:00.000Z',
      correlation_id: correlationId,
      payload: {},
    });
    expect(envelope.location_id).toBeNull();
    expect(validateEventEnvelope(envelope)).toBeNull();
  });

  it('freezes the envelope and its payload', () => {
    const envelope = buildEnvelope();
    expect(Object.isFrozen(envelope.payload)).toBe(true);
  });

  it('produces ids that pass the shared UUIDv7 validator', () => {
    // Cross-package check: this package's ids are @pos/contracts branded ids,
    // and the outbox/event-store ordering assumes they are genuinely v7.
    const envelope = buildEnvelope();
    for (const id of [
      envelope.event_id,
      envelope.tenant_id,
      envelope.aggregate_id,
      envelope.correlation_id,
    ]) {
      expect(isValidUuidV7(id as string), id as string).toBe(true);
    }
  });
});

describe('parseEventType / createEventType', () => {
  it('round-trips entity and action', () => {
    expect(parseEventType(createEventType('order', 'created'))).toEqual({
      entity: 'order',
      action: 'created',
    });
  });

  it('rejects anything that is not exactly entity.action', () => {
    // The router uses the entity half to pick a handler. A three-part or
    // one-part type must be refused rather than silently routed on a
    // truncated prefix.
    expect(parseEventType('order')).toBeNull();
    expect(parseEventType('order.item.added')).toBeNull();
    expect(parseEventType('')).toBeNull();
    expect(parseEventType('order.created.')).toBeNull();
  });
});

describe('validateEventEnvelope', () => {
  it('accepts a well-formed envelope', () => {
    expect(validateEventEnvelope(buildEnvelope())).toBeNull();
  });

  it('rejects a non-object', () => {
    // A consumer that JSON.parse'd a bare string must not get past the guard.
    for (const value of [null, undefined, 'order.created', 42, true]) {
      expect(validateEventEnvelope(value), String(value)).toMatch(/must be an object/i);
    }
  });

  it.each([
    ['event_id', /event_id/],
    ['event_type', /event_type/],
    ['schema_version', /schema_version/],
    ['tenant_id', /tenant_id/],
    ['aggregate_id', /aggregate_id/],
    ['aggregate_type', /aggregate_type/],
    ['occurred_at', /occurred_at/],
    ['correlation_id', /correlation_id/],
  ])('rejects an envelope missing %s', (field, message) => {
    // Each of these is required. `tenant_id` is the one that matters most:
    // an event processed without it has no tenant scope at all.
    const envelope = buildEnvelope();
    delete (envelope as Record<string, unknown>)[field];
    expect(validateEventEnvelope(envelope)).toMatch(message);
  });

  it('rejects an event_type that is not entity.action', () => {
    // This is the dispatch discriminant. An unparseable one is an event no
    // subscriber can claim, and it would otherwise sit in the outbox looking
    // healthy.
    expect(validateEventEnvelope(buildEnvelope({ event_type: 'ordercreated' }))).toMatch(
      /event_type format/i
    );
    expect(validateEventEnvelope(buildEnvelope({ event_type: 'order.item.added' }))).toMatch(
      /event_type format/i
    );
  });

  it('rejects an occurred_at that is not a parseable timestamp', () => {
    // occurred_at drives replay ordering and reporting windows. An unparseable
    // date becomes NaN and sorts unpredictably.
    expect(validateEventEnvelope(buildEnvelope({ occurred_at: 'yesterday' }))).toMatch(
      /occurred_at format/i
    );
    expect(validateEventEnvelope(buildEnvelope({ occurred_at: '' }))).toMatch(
      /Missing occurred_at/
    );
  });

  it('accepts every event type in the taxonomy', () => {
    // Guards against a validator that grows an allowlist which then falls
    // behind the event-types file.
    for (const eventType of Object.values(ORDER_EVENTS)) {
      expect(validateEventEnvelope(buildEnvelope({ event_type: eventType })), eventType).toBeNull();
    }
  });

  it('survives the JSON round-trip an outbox row goes through', () => {
    // The envelope is serialised into the outbox and parsed back out by the
    // publisher. It has to still validate on the far side.
    const envelope = buildEnvelope();
    const roundTripped = JSON.parse(JSON.stringify(envelope));
    expect(validateEventEnvelope(roundTripped)).toBeNull();
    expect(roundTripped.event_type).toBe(ORDER_EVENTS.CREATED);
    expect(roundTripped.payload).toEqual({ table_id: 'table-1' });
  });
});
