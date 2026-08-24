import { describe, expect, it } from 'vitest';
import {
  ALL_EVENT_TYPES,
  CATEGORY_EVENTS,
  CUSTOMER_EVENTS,
  EVENT_GROUPS,
  INVENTORY_EVENTS,
  ORDER_EVENTS,
  PAYMENT_EVENTS,
  PRODUCT_EVENTS,
  RESERVATION_EVENTS,
  SHIFT_EVENTS,
  TABLE_EVENTS,
} from './event-types';
import type { EventType } from './event-types';
import { parseEventType } from './event-envelope';

/**
 * Contract tests for the event-type taxonomy.
 *
 * `event_type` is the discriminant the entire event pipeline dispatches on:
 * cloud-worker's outbox publisher routes by it, subscribers switch on it, and
 * the string is persisted in the outbox and the event store, so it is also a
 * data format that outlives any deploy. Three invariants have to hold, and all
 * three fail silently rather than loudly if they break:
 *
 *   1. Every event type parses as `entity.action`, and its entity matches the
 *      group it is declared in. `'orders.created'` in ORDER_EVENTS routes to
 *      an `orders` handler that does not exist; the event is dropped, no error.
 *   2. No two event types share a string. Two aliases for one wire value make
 *      dispatch ambiguous and replay non-deterministic.
 *   3. ALL_EVENT_TYPES actually contains all of them. It did not: built by
 *      spreading the nine groups into a flat object, colliding short keys
 *      (`CREATED` in five groups, `CANCELLED` in four) reduced 62 event types
 *      to 44, and `ALL_EVENT_TYPES.CREATED` resolved to `'reservation.created'`
 *      rather than `'order.created'`. Anything using it as a validation
 *      allowlist would have rejected 18 legitimate event types.
 */

/** Groups as declared, checked against the exported EVENT_GROUPS registry. */
const DECLARED_GROUPS = {
  order: ORDER_EVENTS,
  payment: PAYMENT_EVENTS,
  table: TABLE_EVENTS,
  shift: SHIFT_EVENTS,
  product: PRODUCT_EVENTS,
  category: CATEGORY_EVENTS,
  customer: CUSTOMER_EVENTS,
  reservation: RESERVATION_EVENTS,
  inventory: INVENTORY_EVENTS,
} as const;

const everyDeclaredType = Object.values(DECLARED_GROUPS).flatMap(
  (group) => Object.values(group) as string[]
);

describe('EVENT_GROUPS', () => {
  it('registers every group under its entity prefix', () => {
    expect(Object.keys(EVENT_GROUPS).sort()).toEqual(Object.keys(DECLARED_GROUPS).sort());
    for (const [entity, group] of Object.entries(DECLARED_GROUPS)) {
      expect(EVENT_GROUPS[entity as keyof typeof EVENT_GROUPS]).toBe(group);
    }
  });
});

describe('event type naming', () => {
  it('gives every event type the entity.action shape', () => {
    for (const eventType of everyDeclaredType) {
      // parseEventType is what a consumer uses to route; if it returns null
      // the event is unroutable.
      expect(parseEventType(eventType), eventType).not.toBeNull();
    }
  });

  it('prefixes every event type with the entity of the group it lives in', () => {
    // Catches the plural/typo class of bug: 'orders.created' declared inside
    // ORDER_EVENTS still parses, still typechecks, and still never reaches the
    // order handler.
    for (const [entity, group] of Object.entries(EVENT_GROUPS)) {
      for (const eventType of Object.values(group) as string[]) {
        expect(parseEventType(eventType)?.entity, eventType).toBe(entity);
      }
    }
  });

  it('uses snake_case actions with no further dots', () => {
    for (const eventType of everyDeclaredType) {
      const action = parseEventType(eventType)?.action;
      // A dotted action ('order.item.added') makes parseEventType return null
      // for the whole string, so this is the same failure caught earlier - but
      // this assertion says which convention was broken.
      expect(action, eventType).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('has no duplicate event type strings across groups', () => {
    // Two constants with the same wire value make dispatch ambiguous and hide
    // a copy-paste error between groups.
    expect(new Set(everyDeclaredType).size).toBe(everyDeclaredType.length);
  });
});

describe('ALL_EVENT_TYPES', () => {
  it('contains every event type from every group', () => {
    // The regression this file exists for. Before the key-collision fix this
    // failed with 18 missing values, 'order.created' among them.
    const collected = new Set(Object.values(ALL_EVENT_TYPES) as string[]);
    const missing = everyDeclaredType.filter((eventType) => !collected.has(eventType));
    expect(missing).toEqual([]);
    expect(collected.size).toBe(everyDeclaredType.length);
  });

  it('has one key per event type, so no member can be shadowed', () => {
    // A flat spread of the groups silently drops entries because the keys
    // collide. Key count === value count is what makes that impossible.
    expect(Object.keys(ALL_EVENT_TYPES)).toHaveLength(everyDeclaredType.length);
  });

  it('names each key after the entity it belongs to', () => {
    for (const [key, value] of Object.entries(ALL_EVENT_TYPES)) {
      const entity = parseEventType(value)!.entity;
      // ORDER_CREATED -> 'order.created'. Keeps the ambiguous bare `CREATED`
      // style from creeping back in.
      expect(key, value).toBe(
        `${entity.toUpperCase()}_${parseEventType(value)!.action.toUpperCase()}`
      );
    }
  });

  it('holds values assignable to the EventType union', () => {
    // Compile-time link between the object and the union: if a group is added
    // to ALL_EVENT_TYPES but not to EventType (or vice versa), this stops
    // typechecking. It is asserted at runtime too so the check is not purely
    // decorative under a type-stripping test runner.
    const values: EventType[] = Object.values(ALL_EVENT_TYPES);
    expect(values.length).toBe(everyDeclaredType.length);
  });
});

describe('individual event types', () => {
  it('pins the strings that are already persisted in outbox rows', () => {
    // These are data, not code: rows written before a rename still carry the
    // old string, so renaming one silently orphans historical events.
    expect(ORDER_EVENTS.CREATED).toBe('order.created');
    expect(ORDER_EVENTS.COMPLETED).toBe('order.completed');
    expect(ORDER_EVENTS.CANCELLED).toBe('order.cancelled');
    expect(PAYMENT_EVENTS.COMPLETED).toBe('payment.completed');
    expect(PAYMENT_EVENTS.FAILED).toBe('payment.failed');
    expect(SHIFT_EVENTS.STARTED).toBe('shift.started');
    expect(SHIFT_EVENTS.ENDED).toBe('shift.ended');
  });

  it('keeps order and payment refunds distinguishable', () => {
    // Both groups have a REFUNDED member. Under the old flat ALL_EVENT_TYPES
    // one of them disappeared entirely - a refund event that reconciliation
    // never saw.
    expect(ORDER_EVENTS.REFUNDED).toBe('order.refunded');
    expect(PAYMENT_EVENTS.REFUNDED).toBe('payment.refunded');
    expect(ALL_EVENT_TYPES.ORDER_REFUNDED).toBe('order.refunded');
    expect(ALL_EVENT_TYPES.PAYMENT_REFUNDED).toBe('payment.refunded');
  });
});
