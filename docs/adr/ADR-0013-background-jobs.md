# ADR-0013: Background Jobs

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team

## Context

Several operations must happen asynchronously, outside the request/response cycle:

- Relaying transactional outbox events to consumers (ADR-0009).
- Retryable external calls: payment webhooks, accounting exports, delivery platform updates, notification dispatch (Phase 0 §46 external integration boundary).
- Sync-related background work between Gateway and Cloud (`docs/architecture/sync-protocol.md`).
- Entitlement/notification threshold jobs (subscription expiry warnings, `docs/architecture/entitlement-architecture.md` §10).

Phase 0 §23 ("Message broker odluka") sets the explicit baseline and explicitly rejects introducing Kafka prematurely:

```text
Ne uvoditi Kafka u V1 samo zato što sistem koristi događaje.

Početni baseline:

PostgreSQL outbox
+
worker
+
Redis/BullMQ za retryable background work

Redis nije source-of-truth za finansijske podatke.

Kafka/NATS/RabbitMQ uvoditi kasnije samo ako postoji stvarna potreba.
```

Phase 0 §49 ("Background jobs") requires background work to run in its own runtime where practical, and specifies required job metadata:

```text
job_id
attempt
max_attempts
backoff
last_error
correlation_id
```

with a defined terminal state: `FAILED / DEAD LETTER` after exhausting `max_attempts`, requiring an alert and a replay procedure.

This is already implemented, not merely planned: `apps/cloud-worker` exists as a separate deployable app (per ADR-0001's module boundary discipline extended to a dedicated runtime) and uses **BullMQ** (confirmed via `apps/cloud-worker/src/health/index.ts`, which reports worker health via BullMQ's `Worker` class — `worker.name` exposes the queue name, `node_modules/bullmq` is a direct dependency).

## Decision

We use the **PostgreSQL outbox + separate `cloud-worker` runtime + Redis/BullMQ** stack as the background job baseline for V1, per Phase 0 §23.

### Two categories of asynchronous work

1. **Transactional outbox relay** (ADR-0009): durable, PostgreSQL-backed. Business-critical state changes are written to an `outbox` table in the same DB transaction as the business write, then relayed by a worker process. This guarantees no event is lost even if the relay crashes mid-flight — the source of truth for "did this event happen" is PostgreSQL, never Redis.
2. **Retryable background work** (BullMQ/Redis): queues for work that is not itself a durable business fact but benefits from retry/backoff/scheduling — e.g. sending a webhook retry, dispatching a notification, running a scheduled report. **Redis is explicitly not the source of truth for financial data** (Phase 0 §23) — anything financially authoritative goes through the outbox/inbox pattern instead, with BullMQ used only for the delivery/retry mechanics around already-durable state.

### Runtime separation

`apps/cloud-worker` is a dedicated deployable process, separate from `apps/cloud-api` (the request-serving NestJS monolith), so that background job load (queue processing, retries, scheduled relays) doesn't compete with or block API request latency, and so the two can be scaled independently.

### Job metadata contract (Phase 0 §49)

Every background job tracks:

| Field            | Purpose                                                                                |
| ---------------- | -------------------------------------------------------------------------------------- |
| `job_id`         | Stable identifier for the job instance                                                 |
| `attempt`        | Current attempt number                                                                 |
| `max_attempts`   | Ceiling before dead-lettering                                                          |
| `backoff`        | Retry delay strategy (exponential, per BullMQ defaults)                                |
| `last_error`     | Most recent failure reason, for diagnosis                                              |
| `correlation_id` | Ties the job back to the originating request/event chain (ADR: see Observability, §53) |

On exhausting `max_attempts`, a job moves to `FAILED / DEAD LETTER` state, which must trigger an alert and support a manual or automated replay procedure — jobs are never silently dropped.

## Alternatives Considered

### Kafka / NATS / RabbitMQ from day one

**Pros:** Built-in ordering, partitioning, high throughput, mature ecosystem tooling for streaming workloads.

**Cons:** Additional infrastructure to operate and monitor; no transactional guarantee with the database on its own (the dual-write problem, per ADR-0009's analysis); overkill at expected V1 message volumes.

**Verdict:** Rejected for V1 per Phase 0 §23's explicit instruction. Revisit only if message volume or streaming-processing needs materialize (same trigger conditions as ADR-0009's Kafka/RabbitMQ migration path).

### Redis as source of truth for job state

**Pros:** Simpler if Redis were the only store.

**Cons:** Explicitly rejected by Phase 0 §23 for financial data; Redis is in-memory-first with weaker durability guarantees than PostgreSQL for critical business facts.

**Verdict:** Redis is used only for the retry/delivery mechanics layer, never as the record of whether a financial event occurred.

### Running background jobs in-process with the API (no separate worker)

**Pros:** Simpler deployment topology, one fewer runtime to operate.

**Cons:** Background job load (relay polling, retries, scheduled work) would compete with API request handling for resources; a spike in background work could degrade API latency; harder to scale independently.

**Verdict:** Rejected — `apps/cloud-worker` exists as a separate runtime specifically to avoid this coupling, per Phase 0 §49's "Cloud worker je odvojen runtime gde je praktično."

## Consequences

### Positive

- No dual-write problem for financially significant events — the outbox pattern gives transactional guarantees (see ADR-0009).
- Independent scaling of API vs. background job processing.
- BullMQ provides mature retry/backoff/dead-letter primitives without introducing a new infrastructure category (Redis is already required for other purposes, e.g. session/token blocklists per ADR-0010).
- Clear job metadata contract makes failures diagnosable and replayable rather than silent.

### Negative

- Two moving pieces for asynchronous work (PostgreSQL outbox relay + BullMQ queues) rather than one unified system — developers must know which pattern applies to which kind of work.
- BullMQ/Redis add an operational dependency (Redis availability, memory sizing, persistence configuration) beyond what a pure DB-only outbox would need.
- Polling-based outbox relay has non-zero latency (mitigated per ADR-0009's mitigation table).

### Mitigations

| Concern                                 | Mitigation                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Choosing the wrong pattern for new work | Document the rule of thumb: financial/durable facts → outbox; retryable delivery/scheduling → BullMQ                    |
| Redis availability risk                 | Redis failure degrades retryable background work, not financial data integrity (which lives in PostgreSQL regardless)   |
| Dead-lettered jobs going unnoticed      | Alerting wired to `FAILED / DEAD LETTER` state, plus the `job_pending`/queue-depth observability metrics (see ADR-0015) |

## Migration / Reversal Plan

### Introducing Kafka/NATS/RabbitMQ later

Same trigger conditions and approach as ADR-0009's Kafka/RabbitMQ migration path: replace the polling-based outbox relay with a broker producer once message volume or streaming-processing needs justify it, while keeping the outbox table as the transactional-write guarantee.

**Trigger conditions:** Sustained message volume that BullMQ/Redis polling cannot handle; a genuine need for multiple independent consumer groups or stream processing.

### Reverting to in-process background work

Not recommended once `cloud-worker` is running in production — would reintroduce API/background resource contention. Only consider for local development simplification, never production.

## References

- Phase 0 §23 (Message broker odluka), §49 (Background jobs)
- ADR-0009 (Transactional Outbox and Inbox Pattern) — the durable-write half of this decision
- `apps/cloud-worker/src/health/index.ts` (confirmed BullMQ `Worker` usage)
- `docs/architecture/sync-protocol.md` (Gateway↔Cloud sync workers, a related but distinct background process)
