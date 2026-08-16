# @pos/event-contracts

Domain event contracts for the Ugostiteljski POS system.

## Overview

This package defines the standard event envelope format and event types for the event-sourced architecture:

- **Event Envelope** - Standard wrapper for all domain events
- **Event Types** - Comprehensive list of all domain events
- **Validation** - Helpers for event validation

## Installation

```bash
pnpm add @pos/event-contracts
```

## Usage

### Creating Events

```typescript
import {
  createEventEnvelope,
  ORDER_EVENTS,
} from '@pos/event-contracts';

const event = createEventEnvelope({
  event_id: eventId,
  event_type: ORDER_EVENTS.CREATED,
  tenant_id: tenantId,
  location_id: locationId,
  aggregate_id: orderId,
  aggregate_type: 'order',
  occurred_at: new Date().toISOString(),
  correlation_id: correlationId,
  payload: {
    table_id: tableId,
    items: [...],
  },
});
```

### Event Envelope Structure

Every event has the following structure:

```typescript
interface EventEnvelope<T> {
  event_id: EventId;          // UUIDv7
  event_type: string;         // 'entity.action'
  schema_version: string;     // Event schema version
  tenant_id: TenantId;        // Tenant owner
  location_id: LocationId;    // Location (nullable)
  aggregate_id: AggregateId;  // Source aggregate
  aggregate_type: string;     // 'order', 'payment', etc.
  occurred_at: string;        // ISO 8601 UTC
  correlation_id: CorrelationId; // Tracing
  causation_id: EventId;      // Event chain
  payload: T;                 // Event-specific data
  metadata?: EventMetadata;   // Optional context
}
```

### Event Types

Event types follow the pattern `entity.action`:

```typescript
import { ORDER_EVENTS, PAYMENT_EVENTS, SHIFT_EVENTS } from '@pos/event-contracts';

// Order events
ORDER_EVENTS.CREATED      // 'order.created'
ORDER_EVENTS.ITEM_ADDED   // 'order.item_added'
ORDER_EVENTS.COMPLETED    // 'order.completed'

// Payment events
PAYMENT_EVENTS.COMPLETED  // 'payment.completed'
PAYMENT_EVENTS.FAILED     // 'payment.failed'

// Shift events
SHIFT_EVENTS.STARTED      // 'shift.started'
SHIFT_EVENTS.ENDED        // 'shift.ended'
```

### Event Handlers

```typescript
import { parseEventType, validateEventEnvelope } from '@pos/event-contracts';

function handleEvent(event: unknown) {
  // Validate envelope
  const error = validateEventEnvelope(event);
  if (error) {
    throw new Error(`Invalid event: ${error}`);
  }

  // Parse event type
  const parsed = parseEventType(event.event_type);
  if (!parsed) {
    throw new Error('Invalid event type format');
  }

  // Route to handler
  switch (event.event_type) {
    case ORDER_EVENTS.CREATED:
      handleOrderCreated(event.payload);
      break;
    // ...
  }
}
```

## Architecture Notes

### Why Event Sourcing?

Events provide:
- Complete audit trail
- Temporal queries (what happened at time X?)
- Event replay for debugging/recovery
- Decoupled microservices

### Event Type Naming

- Format: `entity.action`
- Entity: the domain concept (order, payment, shift)
- Action: past tense verb (created, completed, cancelled)

### Correlation vs Causation

- **Correlation ID**: Links all events in a single request/transaction
- **Causation ID**: Links an event to the specific event that caused it

Example: Order created → Payment initiated → Payment completed
- All share the same correlation_id
- Payment.completed has causation_id = Payment.initiated.event_id

## License

UNLICENSED - Private package for Ugostiteljski POS system.
