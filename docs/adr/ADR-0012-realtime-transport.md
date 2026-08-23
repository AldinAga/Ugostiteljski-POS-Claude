# ADR-0012: Realtime Transport

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- Frontend Team

## Context

Several parts of the system need near-instant state propagation:

- **POS ↔ KDS at a single location**: an order sent from POS must appear on the Kitchen Display System within a second or two, and course/status updates must flow back.
- **Web Admin / Owner Mobile**: need visibility into what's happening at a location without polling, but they are cloud-connected and not part of the site's local transaction path.

Phase 0 §28 ("Realtime lokalno") specifies the local pattern:

```text
POS/KDS
↓
WebSocket
↓
Site Gateway
```

with an explicit reconnect/recovery sequence:

```text
disconnect
↓
reconnect
↓
fetch snapshot/revision
↓
continue deltas
```

and the constraint: **"Realtime je delta transport, ne source-of-truth"** — the realtime channel only carries incremental updates; the durable state lives in SQLite (Gateway) / PostgreSQL (Cloud), per ADR-0004/ADR-0003, and is fetched via snapshot on (re)connect, never reconstructed purely from a stream of deltas.

Phase 0 §29 ("Cloud realtime") covers Web Admin and Owner Mobile separately:

```text
Web Admin i Owner Mobile mogu koristiti:
- WebSocket
- SSE za read-only stream gde ima smisla

Ne slati raw domain events direktno klijentima.
Napraviti client-safe realtime contract.
```

This mirrors `docs/architecture/sync-protocol.md`, which documents the Gateway↔Cloud durable sync path (outbox/inbox, revision-ordered, idempotent) as an entirely separate concern from the local and cloud realtime channels described here — sync moves durable state between Gateway and Cloud; realtime pushes ephemeral UI deltas to connected clients.

## Decision

We use **two distinct WebSocket-based realtime tiers**, both explicitly downstream of durable state, never a source of truth themselves.

### 1. Local realtime: POS/KDS ↔ Site Gateway (WebSocket)

- POS and KDS clients open a WebSocket connection to their local Site Gateway (not directly to Cloud).
- The Gateway pushes deltas for order/ticket state changes that originate from local SQLite transactions (order created, item fired, ticket completed, etc.).
- **Recovery on reconnect**: a client that reconnects (e.g. after a network blip, app relaunch, or long KDS screen sleep) first fetches a snapshot/current revision from the Gateway over REST, then resumes consuming deltas from that point — it never assumes the delta stream alone reconstructs correct state after a gap.
- This channel operates independent of WAN connectivity: it is local-first (Phase 0 §9), so it functions even when the Site Gateway is offline from Cloud.

### 2. Cloud realtime: Web Admin / Owner Mobile ↔ Cloud API (WebSocket / SSE)

- Web Admin and Owner Mobile connect to the Cloud API's realtime endpoint, using WebSocket for bidirectional needs and SSE for simple read-only streams (e.g. a live dashboard feed) where a one-way channel suffices.
- **Client-safe contract**: the Cloud API never forwards raw internal domain events (the `DomainEvent`/outbox envelope shape from ADR-0009) to browser/mobile clients. A dedicated projection/mapping layer translates internal events into a stable, versioned client-facing message contract, so internal event schema changes don't break client compatibility and internal fields are never accidentally leaked.
- This tier is cloud-first (Phase 0 §9): if Cloud is unreachable, Owner Mobile realtime updates simply stop (`Owner Mobile realtime: NO` in the Phase 0 §10 offline capability matrix) — there is no offline fallback for this tier, by design.

### Non-decision: no raw event fan-out, no GraphQL subscriptions

Per Phase 0 §11 (REST + JSON, OpenAPI as the primary API standard, "GraphQL ne uvoditi bez realnog razloga"), we do not introduce GraphQL subscriptions as an alternative realtime mechanism. Realtime is additive to the REST/JSON contract, not a competing paradigm.

## Alternatives Considered

### Long-polling instead of WebSocket

**Pros:** Simpler infrastructure, works through more restrictive proxies/firewalls.

**Cons:** Higher latency for the sub-second POS→KDS requirement; more request overhead at the connection volumes expected per site.

**Verdict:** Rejected for local realtime where latency matters most; SSE (a lighter-weight long-lived alternative) is used instead of polling where only cloud, one-way delivery is needed.

### Direct POS/KDS → Cloud WebSocket (skip the Gateway)

**Pros:** One fewer hop; simpler mental model.

**Cons:** Breaks the local-first requirement (Phase 0 §9) — POS/KDS must keep working when WAN is down; contradicts the Site Gateway's role as local authority (Phase 0 §8, ADR-0004).

**Verdict:** Rejected — local realtime must terminate at the Gateway, not Cloud.

### Forwarding raw domain events to Web/Mobile clients

**Pros:** Less mapping code; clients get everything immediately.

**Cons:** Explicitly rejected by Phase 0 §29; couples client compatibility to internal event schema evolution (ADR-0009's `schema_version` becomes a client-breaking concern); risks leaking internal-only fields.

**Verdict:** Rejected — a dedicated client-safe contract layer is required.

## Consequences

### Positive

- POS/KDS realtime keeps working during WAN outages (local-first).
- Cloud clients get a stable, versioned contract insulated from internal event/schema churn.
- Consistent "snapshot + deltas" pattern across both tiers simplifies reconnect logic and testing.
- WebSocket/SSE choice matches each tier's actual requirement (bidirectional for POS/KDS interaction, read-only stream option for dashboards).

### Negative

- Two separate realtime implementations (Gateway-hosted, Cloud-hosted) to build, operate, and monitor.
- The client-safe mapping layer for Cloud realtime is extra code that must be kept in sync with internal event evolution.
- WebSocket connection scaling/reconnect-storm handling needs explicit attention at both the Gateway (many POS/KDS per site) and Cloud (many Web Admin/Owner Mobile sessions across all tenants) tiers.

### Mitigations

| Concern                        | Mitigation                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Reconnect storms               | Snapshot-then-delta pattern with jittered backoff on reconnect (mirrors sync-protocol.md's backoff approach)        |
| Contract drift                 | Versioned client-safe realtime contract, tested independently of internal event shape                               |
| Two implementations to operate | Both instrumented per ADR-0015 (Observability) — `realtime connections` is an explicit minimum metric (Phase 0 §54) |

## Migration / Reversal Plan

### Introducing a message broker for cloud realtime fan-out

If Cloud realtime connection volume outgrows a single-process pub/sub (e.g. multiple Cloud API instances need to fan out the same event to sockets held by other instances):

1. Introduce Redis pub/sub (already present per ADR-0013's BullMQ/Redis dependency) as the cross-instance fan-out layer.
2. Keep the client-safe contract and WebSocket/SSE termination unchanged from the client's perspective.

**Trigger conditions:** Cloud API horizontally scales to multiple instances with realtime clients distributed across them.

### Reverting to polling

Not recommended for local realtime (breaks the sub-second POS→KDS requirement). For Cloud SSE-based read-only streams, reverting to polling is a low-risk fallback if SSE proves operationally difficult behind certain infrastructure (e.g. specific load balancer/proxy incompatibilities).

## References

- Phase 0 §9 (Local-first i cloud-first granice), §10 (Offline Capability Matrix), §11 (API standard), §28 (Realtime lokalno), §29 (Cloud realtime)
- `docs/architecture/sync-protocol.md` (durable Gateway↔Cloud sync — a distinct concern from realtime delta transport)
- ADR-0004 (Gateway Database), ADR-0009 (Outbox/Inbox Pattern)
