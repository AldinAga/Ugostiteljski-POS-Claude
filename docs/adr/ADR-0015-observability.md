# ADR-0015: Observability

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- DevOps/Infrastructure

## Context

The system spans multiple runtimes (Cloud API, Cloud Worker, Site Gateway, POS/KDS web clients, Owner Mobile) connected by sync, realtime, and background-job pipelines (ADR-0009, ADR-0012, ADR-0013). Diagnosing a problem — a slow checkout, a stuck sync, a failed fiscal request — requires being able to trace one logical operation across all of these boundaries.

Phase 0 §52 ("Logging") mandates structured JSON logging with a fixed field set:

```text
timestamp
level
service
environment
correlation_id
tenant_id
location_id
user_id
device_id
event
error_code
```

with an explicit prohibition: never log passwords, tokens, private keys, or unnecessary fiscal/payment secrets.

Phase 0 §53 ("Correlation ID") requires that a single checkout be traceable across every hop it touches:

```text
POS
Gateway
Payment
Fiscalization
Print
Cloud sync
```

with the correlation ID propagated through HTTP calls, domain events, and background jobs — consistent with the `correlation_id` field already present in the domain event envelope (ADR-0009) and the sync protocol's outbox/inbox rows (`docs/architecture/sync-protocol.md`).

Phase 0 §54 ("Observability") sets the instrumentation baseline:

```text
OpenTelemetry
Prometheus-compatible metrics
Grafana
structured log backend

Vendor-neutral instrumentation gde je moguće.

Minimum metrics:
- API latency/error rate
- DB latency
- outbox depth
- sync lag
- realtime connections
- print queue
- fiscal pending
- entitlement revision
- device heartbeat
```

## Decision

We adopt **OpenTelemetry** for tracing/metrics instrumentation, **Prometheus-compatible metrics** with **Grafana** for dashboards, and **structured JSON logging** shipped to a centralized log backend — chosen to be vendor-neutral wherever practical, so the cloud-provider decision (ADR-0014, still PROPOSED) does not lock in a specific observability vendor.

### Structured logging

Every log line across every service emits JSON with at minimum the Phase 0 §52 field set (`timestamp`, `level`, `service`, `environment`, `correlation_id`, `tenant_id`, `location_id`, `user_id`, `device_id`, `event`, `error_code`). Secrets — passwords, tokens, private keys, fiscal/payment secrets — are never logged, enforced by log-serialization allowlisting/redaction rather than per-call-site discipline alone.

### Correlation ID propagation

A single `correlation_id` is generated at the entry point of a logical operation (e.g. when a POS checkout begins) and threaded through:

- HTTP calls between POS → Gateway → Cloud API → external providers (payment, fiscalization, print adapters — Phase 0 §46);
- domain events (already part of the `DomainEvent` envelope per ADR-0009);
- background jobs (already part of the required job metadata per ADR-0013's `correlation_id` field);
- sync outbox/inbox rows (`docs/architecture/sync-protocol.md`'s `correlation_id` column).

This is implemented today via `apps/cloud-api/src/common/middleware/correlation-id.middleware.ts` (confirmed registered in `app.module.ts`), which is the Cloud API's entry point for assigning/propagating the ID; the same discipline extends to Gateway and Worker processes.

### Metrics baseline

At minimum, the following are exposed in Prometheus-compatible format and visualized in Grafana:

| Metric                 | Why it matters                                                                  |
| ---------------------- | ------------------------------------------------------------------------------- |
| API latency/error rate | Core service health                                                             |
| DB latency             | Query performance, connection pool health                                       |
| Outbox depth           | Are events being relayed promptly (ADR-0009)                                    |
| Sync lag               | Time from `occurred_at` to `acked_at` (sync-protocol.md §7)                     |
| Realtime connections   | WebSocket/SSE connection counts (ADR-0012)                                      |
| Print queue            | Local print job backlog (Phase 0 §50)                                           |
| Fiscal pending         | Outstanding fiscal requests awaiting confirmation                               |
| Entitlement revision   | Whether Gateways are current on entitlement state (entitlement-architecture.md) |
| Device heartbeat       | Device liveness (`last_seen_at`, ADR-0019)                                      |

### Tracing

OpenTelemetry spans wrap the same logical operations the correlation ID tracks, giving both a human-searchable log trail (via `correlation_id`) and a structured trace view (via OTel span IDs) for the same request/event chain.

## Alternatives Considered

### Vendor-specific APM (e.g. a single provider's proprietary agent)

**Pros:** Often faster to set up, richer out-of-box dashboards.

**Cons:** Locks instrumentation to one vendor before the cloud provider itself is even decided (ADR-0014 is still PROPOSED); contradicts "vendor-neutral instrumentation gde je moguće" (Phase 0 §54).

**Verdict:** Rejected as the default; a vendor APM could still be layered on top of OpenTelemetry data later without re-instrumenting code, since OTel exporters are pluggable.

### Unstructured/plain-text logging

**Pros:** Simpler to write ad hoc.

**Cons:** Not machine-parseable at the scale of multiple services/tenants; can't reliably support the correlation-ID-driven cross-service trace requirement of Phase 0 §53.

**Verdict:** Rejected — structured JSON logging is required from the start.

### Skipping metrics until scale demands it

**Pros:** Less upfront instrumentation work.

**Cons:** The specific failure modes this system must handle well (outbox backlog, sync lag, fiscal pending, entitlement staleness) are exactly the kind of slow-building problems that are invisible without metrics until they cause an incident.

**Verdict:** Rejected — the Phase 0 §54 minimum metric list is treated as a baseline requirement, not an optimization to defer.

## Consequences

### Positive

- One correlation ID makes a full checkout traceable end-to-end across POS, Gateway, Payment, Fiscalization, Print, and Cloud sync — critical for diagnosing production incidents in a distributed, partially-offline system.
- Vendor-neutral instrumentation keeps the observability stack decoupled from the still-undecided cloud provider choice (ADR-0014).
- The minimum metric list directly targets this system's actual risk areas (sync lag, outbox depth, fiscal pending) rather than generic infra metrics alone.

### Negative

- Structured logging + correlation ID propagation must be threaded through every new integration point by convention — a missed propagation point creates a trace gap.
- Running OpenTelemetry collectors, Prometheus, and Grafana (or their managed equivalents) is additional operational surface.

### Mitigations

| Concern                                               | Mitigation                                                                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Missed correlation ID propagation                     | Shared middleware/interceptor pattern (`correlation-id.middleware.ts`) applied consistently across services rather than per-call-site discipline |
| Secret leakage in logs                                | Redaction/allowlisting at the log-serialization layer, not per-call-site discipline                                                              |
| Operational surface of the observability stack itself | Deployed via the same managed-service-first approach as ADR-0014 (e.g. managed Prometheus/Grafana where the eventual cloud provider offers it)   |

## Migration / Reversal Plan

### Adding a vendor APM layer

OpenTelemetry's pluggable exporters allow adding a vendor-specific backend (e.g. for richer APM features) without re-instrumenting application code — only the exporter configuration changes.

**Trigger conditions:** A specific vendor APM capability becomes a genuine operational need not met by the OSS stack.

### Consolidating logs/metrics/traces onto a single vendor platform

If the eventual cloud provider (ADR-0014) offers a strong integrated observability suite, logs/metrics/traces can be redirected to it via OpenTelemetry Collector configuration changes, without touching instrumentation code in services.

**Trigger conditions:** Cloud provider selection (ADR-0014) lands on a provider with a compelling native observability offering.

## References

- Phase 0 §52 (Logging), §53 (Correlation ID), §54 (Observability)
- `apps/cloud-api/src/common/middleware/correlation-id.middleware.ts`
- ADR-0009 (Outbox/Inbox — `correlation_id` in event envelope), ADR-0013 (Background Jobs — `correlation_id` in job metadata), ADR-0014 (Deployment — provider-neutral requirements)
- `docs/architecture/sync-protocol.md` §7 (Metrics)
