/**
 * @pos/event-contracts
 *
 * Event definitions and schemas shared by cloud-api, cloud-worker and
 * site-gateway.
 *
 * This barrel used to be `export {}` while README.md documented
 * `import { createEventEnvelope, ORDER_EVENTS } from '@pos/event-contracts'`
 * and event-envelope.ts / event-types.ts sat next to it fully written. The
 * package's entire public surface was therefore unreachable: every documented
 * import resolved to nothing. index.test.ts pins the surface so it cannot
 * silently empty out again.
 */

// Event envelope
export {
  // Types
  type EventEnvelope,
  type EventMetadata,
  // Constants
  EVENT_ENVELOPE_SCHEMA_VERSION,
  // Functions
  createEventEnvelope,
  parseEventType,
  createEventType,
  validateEventEnvelope,
} from './event-envelope';

// Event types
export {
  // Types
  type EventType,
  // Constants
  ORDER_EVENTS,
  PAYMENT_EVENTS,
  TABLE_EVENTS,
  SHIFT_EVENTS,
  PRODUCT_EVENTS,
  CATEGORY_EVENTS,
  CUSTOMER_EVENTS,
  RESERVATION_EVENTS,
  INVENTORY_EVENTS,
  ALL_EVENT_TYPES,
  EVENT_GROUPS,
} from './event-types';
