# ADR-0009: Transactional Outbox and Inbox Pattern

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Backend Team
- Integration Team

## Context

The Ugostiteljski POS system requires reliable asynchronous communication between components:

- **Cloud API → External systems**: Payment webhooks, accounting exports, delivery platform updates
- **Cloud API → Site Gateways**: Menu updates, configuration changes, pricing updates
- **Site Gateways → Cloud API**: Order submissions, inventory updates, sync status
- **Between modules within Cloud API**: Order created → Kitchen notified → Inventory reserved

Requirements:

- **Reliability**: No message loss, even during failures
- **Ordering**: Messages processed in order per aggregate (tenant, site, order)
- **Exactly-once processing**: Deduplication for critical operations
- **Scalability**: Handle burst traffic without blocking main flow
- **Observability**: Track message flow, failures, and reprocessing
- **Retry handling**: Automatic retries with exponential backoff

## Decision

We will implement the **Transactional Outbox Pattern** for reliable message publishing and the **Inbox Pattern** for reliable message consumption.

### Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                    Cloud API                                  │
│  ┌─────────────┐    ┌─────────────┐    ┌─────────────┐      │
│  │  Module A   │───▶│ Outbox      │───▶│ Message     │      │
│  │ (Producer)  │    │ Table       │    │ Relay       │      │
│  └─────────────┘    └─────────────┘    └──────┬──────┘      │
│                                               │              │
│  ┌─────────────┐    ┌─────────────┐           │              │
│  │  Module B   │◀───│ Inbox       │◀──────────┘              │
│  │ (Consumer)  │    │ Table       │                          │
│  └─────────────┘    └─────────────┘                          │
└─────────────────────────────────────────────────────────────┘
```

### Outbox Pattern Implementation

**Database Table**:

```sql
CREATE TABLE outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type VARCHAR(100) NOT NULL,    -- 'order', 'menu', 'site'
  aggregate_id UUID NOT NULL,
  event_type VARCHAR(200) NOT NULL,        -- 'order.created', 'menu.updated'
  payload JSONB NOT NULL,
  metadata JSONB DEFAULT '{}',             -- headers, correlation_id, etc.
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  publish_attempts INT DEFAULT 0,
  last_error TEXT
);

CREATE INDEX idx_outbox_unpublished ON outbox(created_at)
  WHERE published_at IS NULL;
CREATE INDEX idx_outbox_aggregate ON outbox(aggregate_type, aggregate_id);
```

**Publishing in Transaction**:

```typescript
@Injectable()
export class OutboxService {
  constructor(private prisma: PrismaService) {}

  async publish(
    aggregateType: string,
    aggregateId: string,
    eventType: string,
    payload: unknown,
    metadata: Record<string, any> = {}
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // 1. Perform business logic (e.g., create order)
      const order = await tx.order.create({ data: payload });

      // 2. Write to outbox in same transaction
      await tx.outbox.create({
        data: {
          aggregateType,
          aggregateId,
          eventType,
          payload,
          metadata: {
            ...metadata,
            correlationId: metadata.correlationId || randomUUID(),
            causationId: metadata.causationId,
          },
        },
      });
    });
  }
}
```

**Message Relay** (Polling or CDC):

```typescript
@Injectable()
export class OutboxRelay {
  constructor(
    private prisma: PrismaService,
    private messageBus: MessageBus
  ) {}

  @Cron('*/5 * * * * *') // Every 5 seconds
  async relay() {
    const messages = await this.prisma.outbox.findMany({
      where: { publishedAt: null, publishAttempts: { lt: 10 } },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });

    for (const msg of messages) {
      try {
        await this.messageBus.publish(msg.eventType, msg.payload, msg.metadata);
        await this.prisma.outbox.update({
          where: { id: msg.id },
          data: { publishedAt: new Date() },
        });
      } catch (error) {
        await this.prisma.outbox.update({
          where: { id: msg.id },
          data: {
            publishAttempts: { increment: 1 },
            lastError: error.message,
          },
        });
      }
    }
  }
}
```

### Inbox Pattern Implementation

**Database Table**:

```sql
CREATE TABLE inbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id VARCHAR(255) NOT NULL UNIQUE,  -- External message ID
  event_type VARCHAR(200) NOT NULL,
  payload JSONB NOT NULL,
  metadata JSONB DEFAULT '{}',
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  processing_error TEXT,
  handler VARCHAR(200) NOT NULL
);

CREATE INDEX idx_inbox_unprocessed ON inbox(received_at)
  WHERE processed_at IS NULL;
```

**Processing with Deduplication**:

```typescript
@Injectable()
export class InboxProcessor {
  constructor(private prisma: PrismaService) {}

  async process(message: IncomingMessage): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // 1. Try to insert into inbox (deduplication via unique constraint)
      try {
        await tx.inbox.create({
          data: {
            messageId: message.id,
            eventType: message.type,
            payload: message.payload,
            metadata: message.metadata,
            handler: this.getHandlerName(message.type),
          },
        });
      } catch (error) {
        if (error.code === 'P2002') {
          // Unique constraint violation
          return; // Already processed
        }
        throw error;
      }

      // 2. Process the message
      await this.handleMessage(message);

      // 3. Mark as processed
      await tx.inbox.update({
        where: { messageId: message.id },
        data: { processedAt: new Date() },
      });
    });
  }
}
```

### Domain Events Structure

```typescript
// Shared kernel
export interface DomainEvent<T = unknown> {
  eventId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  occurredAt: string; // ISO 8601
  payload: T;
  metadata?: {
    correlationId?: string;
    causationId?: string;
    tenantId?: string;
    siteId?: string;
  };
}

// Example events
export interface OrderCreatedEvent {
  orderId: string;
  siteId: string;
  tableNumber: number;
  items: OrderItem[];
  total: number;
}

export interface MenuUpdatedEvent {
  menuId: string;
  changes: MenuChange[];
}
```

### Site Gateway Sync Integration

For Site Gateway synchronization, we use a dedicated sync queue:

```typescript
// Outbox event for site gateway
{
  eventType: 'site.sync.required',
  aggregateType: 'site',
  aggregateId: 'site-uuid',
  payload: {
    siteId: 'site-uuid',
    entityTypes: ['menu', 'pricing', 'config'],
    since: '2026-08-10T10:00:00Z'
  }
}

// Site Gateway polls or receives webhook
// Processes sync queue locally
```

## Alternatives Considered

### Direct HTTP Calls Between Services

**Pros:**

- Simple to implement
- Immediate feedback
- No additional infrastructure

**Cons:**

- Tight coupling
- No retry on failure (unless implemented per call)
- Cascade failures
- Not suitable for offline Site Gateways

**Verdict**: Not reliable enough for our requirements.

### Message Queue Only (RabbitMQ, Kafka)

**Pros:**

- Built-in ordering, retries, dead letter queues
- High throughput
- Mature tooling

**Cons:**

- Additional infrastructure to manage
- No transactional guarantee with database
- Dual-write problem (database + message queue)

**Verdict**: Use message queue for delivery, but outbox ensures transactional consistency.

### Change Data Capture (CDC) Only

**Pros:**

- No application code changes
- Captures all changes
- Real-time

**Cons:**

- Exposes internal schema
- Hard to map to domain events
- Ordering per aggregate not guaranteed
- Requires CDC tool (Debezium)

**Verdict**: Can be combined with outbox, but outbox gives us domain-level events.

### Event Sourcing

**Pros:**

- Complete audit trail
- Time-travel debugging
- Rebuild state from events

**Cons:**

- Significant complexity
- New paradigm for team
- Event schema evolution challenges
- Projections need maintenance

**Verdict**: Overkill for current requirements. Can adopt for specific aggregates later.

## Consequences

### Positive

- **Transactional guarantee**: Database write + message publish atomic
- **No message loss**: Outbox persists until acknowledged
- **Exactly-once**: Inbox deduplication prevents duplicate processing
- **Ordering**: Per-aggregate ordering preserved
- **Observability**: Full audit trail in database
- **Replayability**: Reprocess failed messages
- **Offline support**: Site Gateway polls sync queue

### Negative

- **Latency**: Polling interval adds delay (5s default)
- **Storage**: Outbox/inbox tables grow, need cleanup
- **Complexity**: Additional infrastructure and patterns
- **Message size**: Large payloads in JSONB (limit to ~1MB)

### Mitigations

| Concern        | Mitigation                                        |
| -------------- | ------------------------------------------------- |
| Latency        | Reduce poll interval, use CDC for critical paths  |
| Storage growth | Archive processed messages, retention policy      |
| Large payloads | Store blob in object storage, reference in outbox |
| Complexity     | Centralize in shared library, good documentation  |

## Migration / Reversal Plan

### Adding Kafka/RabbitMQ

If message volume increases significantly:

1. Replace polling relay with Kafka producer
2. Consumers subscribe to Kafka topics
3. Keep outbox for transactional guarantee
4. Use Kafka for ordering, partitioning

**Trigger conditions**:

- > 10,000 messages/second
- Need for streaming processing
- Multiple consumer groups

### Moving to Event Sourcing

If audit trail becomes critical:

1. Identify aggregates for event sourcing
2. Implement event store
3. Migrate outbox events to event store
4. Build projections for read models

**Trigger conditions**:

- Regulatory audit requirements
- Complex business logic needing replay

### Cleanup Strategy

```sql
-- Archive processed outbox messages older than 30 days
INSERT INTO outbox_archive
SELECT * FROM outbox
WHERE published_at < NOW() - INTERVAL '30 days';

DELETE FROM outbox
WHERE published_at < NOW() - INTERVAL '30 days';

-- Similar for inbox
```

## References

- [Transactional Outbox Pattern](https://microservices.io/patterns/data/transactional-outbox.html)
- [Inbox Pattern](https://enterpriseintegrationpatterns.com/patterns/messaging/IdempotentReceiver.html)
- [Outbox Pattern with Prisma](https://www.prisma.io/blog/outbox-pattern-prisma)
- [Event-Driven Architecture](https://martinfowler.com/articles/201701-event-driven.html)
