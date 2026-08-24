import { describe, expect, it } from 'vitest';
import * as eventContracts from './index';

/**
 * Public surface test for @pos/event-contracts.
 *
 * This one is not hypothetical. Until this suite was written, index.ts was
 * literally `export {}` while README.md documented
 * `import { createEventEnvelope, ORDER_EVENTS } from '@pos/event-contracts'`
 * and both implementation files sat beside it, complete. cloud-worker's
 * OutboxPublisherWorker carries a comment saying its local `OutboxEvent` will
 * "map to the @pos/event-contracts EventEnvelope" - it could not have, because
 * the package exported nothing at all. Nothing in the repo failed, because
 * nothing had tried yet.
 *
 * The barrel is the only thing a consumer sees, so it gets asserted directly.
 */

const EXPECTED_RUNTIME_EXPORTS = [
  // event-envelope
  'EVENT_ENVELOPE_SCHEMA_VERSION',
  'createEventEnvelope',
  'parseEventType',
  'createEventType',
  'validateEventEnvelope',
  // event-types
  'ORDER_EVENTS',
  'PAYMENT_EVENTS',
  'TABLE_EVENTS',
  'SHIFT_EVENTS',
  'PRODUCT_EVENTS',
  'CATEGORY_EVENTS',
  'CUSTOMER_EVENTS',
  'RESERVATION_EVENTS',
  'INVENTORY_EVENTS',
  'ALL_EVENT_TYPES',
  'EVENT_GROUPS',
].sort();

describe('the @pos/event-contracts public surface', () => {
  it('exports exactly the documented runtime symbols', () => {
    expect(Object.keys(eventContracts).sort()).toEqual(EXPECTED_RUNTIME_EXPORTS);
  });

  it('is not empty', () => {
    // Stated separately and bluntly, because "the barrel exports nothing" was
    // the actual state of this package and the assertion above would read as a
    // formatting detail without it.
    expect(Object.keys(eventContracts).length).toBeGreaterThan(0);
  });

  it('exports no undefined bindings', () => {
    for (const name of EXPECTED_RUNTIME_EXPORTS) {
      expect(eventContracts[name as keyof typeof eventContracts], name).toBeDefined();
    }
  });

  it('supports the exact usage the README documents', () => {
    // Copied from README.md. If the README example stops compiling or running,
    // this fails.
    const event = eventContracts.createEventEnvelope({
      event_id: '018f3b7a-1234-7000-8000-00000000000e' as never,
      event_type: eventContracts.ORDER_EVENTS.CREATED,
      tenant_id: '018f3b7a-1234-7000-8000-000000000001' as never,
      location_id: '018f3b7a-1234-7000-8000-000000000002' as never,
      aggregate_id: '018f3b7a-1234-7000-8000-00000000000a' as never,
      aggregate_type: 'order',
      occurred_at: new Date().toISOString(),
      correlation_id: '018f3b7a-1234-7000-8000-000000000005' as never,
      payload: { table_id: 'table-1', items: [] },
    });

    expect(eventContracts.validateEventEnvelope(event)).toBeNull();
    expect(event.event_type).toBe('order.created');
    expect(eventContracts.parseEventType(event.event_type)).toEqual({
      entity: 'order',
      action: 'created',
    });
  });
});
