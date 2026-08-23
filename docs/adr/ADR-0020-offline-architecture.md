# ADR-0020: Offline Architecture

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team

## Context

A restaurant's internet connection is not a dependency the POS can afford to have for its core operational path: orders must still be taken, sent to the kitchen, and printed even if the WAN is down. At the same time, catalog data, pricing, entitlements, and cross-location reporting are legitimately cloud-owned and cannot be fully replicated/authoritative at every site. The system needs an explicit, documented boundary for what works offline, what doesn't, and how state reconciles when connectivity returns.

Phase 0 §9 ("Local-first i cloud-first granice") draws this boundary:

```text
Local-first:
- POS orders
- KDS
- lokalna štampa
- critical payment coordination
- lokalna fiskalizacija kada provider to omogućava
- local entitlement enforcement
- critical device state

Cloud-first:
- Web Admin
- Owner Mobile
- long-range analytics
- centralni reporting
- centralni subscription
- fleet health
- remote administration

Cloud ne sme biti dependency za svaki račun.
```

("Cloud must not be a dependency for every receipt/bill.")

Phase 0 §10 gives the concrete Offline Capability Matrix, elaborated further in `docs/architecture/local-cloud-ownership.md` §6:

```text
Create order                  YES (Gateway)
Send order to KDS             YES (Gateway)
Internal thermal print        YES (Gateway)
Local card/fiscal flow        DEPENDS ON PROVIDER
Owner Mobile realtime         NO (Cloud-first)
Cloud analytics               DELAYED
Remote entitlement update     DELAYED
Catalog changes               DELAYED (primenjuju se pri sledećem sync-u)
Price changes                 DELAYED
Device revoke                 DELAYED (primenjuje se pri sledećem inbox sync-u)
Module policy change          DELAYED
```

`docs/architecture/local-cloud-ownership.md` further establishes the **ownership-based conflict resolution rule** that makes offline operation safe rather than merely possible: conflicts are resolved by fixed ownership (Gateway owns operational state — orders, payments, stock movements; Cloud owns catalog/pricing/recipes/tenancy/entitlement policy), never by generic `last write wins`, and financial history is append-only, never overwritten.

Phase 0 §85 ("Synthetic Technical Vertical Slice") requires this whole path to be proven end-to-end before any real POS Order domain work begins:

```text
Test POS UI
↓
Site Gateway
↓
SQLite transaction
↓
Outbox
↓
WAN offline
↓
WAN reconnect
↓
Cloud
↓
Cloud Inbox
↓
PostgreSQL
↓
ACK
↓
Realtime update
```

with the explicit purpose: "Cilj je dokaz infrastrukture" (the goal is proof of the infrastructure, not a real order) — i.e. the offline-to-online round trip itself is the thing being validated, deliberately decoupled from actual order domain logic.

## Decision

### Local-first / Cloud-first split is a hard architectural boundary

Operations in the local-first list (order-taking, KDS, local printing, critical payment coordination, local fiscalization where the provider allows it, local entitlement enforcement, critical device state) must function with the Site Gateway as local authority (ADR-0004), independent of WAN connectivity. Operations in the cloud-first list (Web Admin, Owner Mobile, long-range analytics, central reporting, central subscription, fleet health, remote administration) are allowed to require connectivity, because none of them sit on the critical path of "can this restaurant serve a customer right now."

### The offline write path: local durability first, sync second

Every local write (an order, a payment, a stock movement) commits to the Gateway's local SQLite database (ADR-0004) inside a transaction that also writes a corresponding row to the local `sync_outbox` table (`docs/architecture/sync-protocol.md` §2.2) — the same transactional-outbox discipline used cloud-side (ADR-0009), applied locally. The write is durable and immediately usable at the site the moment the SQLite transaction commits; delivery to Cloud is a separate, best-effort, retried background concern (the Gateway sync worker, `sync-protocol.md` §2.3) that does not block the local operation.

### Reconnection is automatic and idempotent

When WAN connectivity returns after an outage, the Gateway sync worker resumes draining `sync_outbox` automatically — no manual intervention required — using `Idempotency-Key: <event_id>` on each POST so that a partially-acknowledged batch (e.g. Cloud processed the write but the Gateway didn't receive the ACK before disconnecting again) never creates a duplicate on retry (`sync-protocol.md` §2.6). The Cloud inbox's `event_id` uniqueness constraint is the deduplication mechanism (ADR-0009).

### Cloud → Gateway direction uses monotonic revisions, never timestamps

Centrally-owned data (catalog, pricing, recipes, entitlements, device registry, module policy) flows Gateway-ward as revision-numbered updates, not timestamped ones — `docs/architecture/sync-protocol.md` §3.2 and `local-cloud-ownership.md` §5 are explicit that timestamps are insufficient for correctness here (clock skew, out-of-order delivery). A Gateway rejects/defers an out-of-order revision (e.g. revision N+2 arriving before N+1) rather than applying it, and catches back up via the revision-range recovery endpoint on reconnect (`sync-protocol.md` §4.2).

### Conflicts are resolved by ownership, never generic merge

Per `local-cloud-ownership.md` §3-4: if the Gateway owns a field (order status, payment, stock movement), the Gateway's value wins, full stop — Cloud never overwrites Gateway-owned operational state. If Cloud owns a field (product price, recipe, entitlement policy), Cloud's value wins. Neither side is permitted to write the other's authoritative fields. This eliminates an entire class of merge-conflict logic that a generic `last write wins` approach would otherwise require, at the cost of requiring every entity to have a clearly assigned owner up front (already captured in the Data Ownership Matrix).

### The offline capability matrix is the contract with users/support

The YES/DEPENDS/NO/DELAYED matrix (Phase 0 §10) is not just an internal design note — it is the basis for what the product can honestly tell restaurant staff and support about what still works when the internet is down, and it must be kept accurate as new features are added (each new feature needs an explicit entry: does it work offline, and if not, is that acceptable given its cloud-first classification).

### Proof-of-infrastructure precedes real domain implementation

Per Phase 0 §85, the full round trip (local write → SQLite commit → outbox → simulated WAN-offline period → reconnect → Cloud inbox → PostgreSQL commit → ACK → realtime update back to the client) must be demonstrated end-to-end with a synthetic test entity before real Order domain logic is built on top of it — validating the infrastructure independent of business logic correctness.

## Alternatives Considered

### Cloud-required for all writes (no local durability)

**Pros:** Simplest consistency model — one source of truth, no offline reconciliation logic needed at all.

**Cons:** Directly contradicts the core product requirement that a restaurant must be able to serve customers during a WAN outage; explicitly rejected by Phase 0 §9's "Cloud ne sme biti dependency za svaki račun."

**Verdict:** Rejected — this is the primary reason offline architecture exists as a first-class concern in this system.

### Generic last-write-wins conflict resolution

**Pros:** Simpler to implement than an ownership matrix — no need to classify every entity's authoritative owner.

**Cons:** Explicitly rejected for financial transactions by both `sync-protocol.md` §1 and `local-cloud-ownership.md` §1; a naive LWW could let a stale Cloud-side write clobber a Gateway's authoritative order/payment state, or vice versa, silently corrupting financial history.

**Verdict:** Rejected — ownership-based resolution is required specifically because this system handles money and must never silently lose or overwrite transactional history.

### Timestamp-based revision ordering

**Pros:** Simpler than a monotonic counter — no need to coordinate revision assignment centrally.

**Cons:** Explicitly rejected by `sync-protocol.md` §3.2 ("Timestamp nije dovoljan za revision"); clock skew between Gateway and Cloud, and clock rollback risk (addressed separately in the entitlement architecture's clock-tamper detection), make timestamps unreliable for strict ordering guarantees.

**Verdict:** Rejected in favor of a monotonic revision counter assigned centrally by Cloud.

### Skipping the synthetic vertical slice, building offline sync directly into the real Order domain

**Pros:** No throwaway test-entity code; slightly less upfront work.

**Cons:** Explicitly rejected by Phase 0 §85; conflating infrastructure validation with domain logic correctness makes it hard to tell whether a bug is in the sync/outbox plumbing or in order business rules.

**Verdict:** Rejected — the synthetic slice validates infrastructure in isolation first.

## Consequences

### Positive

- Restaurants keep operating (orders, KDS, printing, local payment/fiscal where supported) through WAN outages, meeting the core product requirement.
- Ownership-based conflict resolution eliminates an entire class of ambiguous merge-conflict bugs for financial data.
- Idempotent, automatic reconnection sync means no manual recovery step is needed after an outage.
- The offline capability matrix gives a clear, honest contract for what does and doesn't work offline — useful for both product decisions and support scripts.

### Negative

- Cloud-owned data (catalog, prices, entitlement updates, device revokes) is necessarily DELAYED at the Gateway during an outage — a price change or a device revoke will not take effect at an offline site until reconnection, which is an accepted but real limitation.
- Every entity needs an explicit ownership assignment; a newly added entity without one is an unresolved conflict-resolution gap.
- The dual outbox pattern (local SQLite outbox at the Gateway, PostgreSQL outbox at Cloud, per ADR-0009) means two similar-but-distinct implementations of the same durability pattern to maintain.

### Mitigations

| Concern                                                     | Mitigation                                                                                                                                                                                                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delayed propagation of Cloud-owned changes during an outage | Explicitly documented in the offline capability matrix; entitlement hard-lock and device-revoke delay is an accepted, bounded risk mitigated by local entitlement enforcement still applying based on the last-synced signed snapshot |
| New entity missing an ownership assignment                  | Data Ownership Matrix (`local-cloud-ownership.md` §2) reviewed as part of adding any new synced entity type                                                                                                                           |
| Two outbox implementations to maintain                      | Both follow the same conceptual pattern (durable local write + relay), documented together in `sync-protocol.md` and ADR-0009 to keep them conceptually aligned even though the storage engines differ (SQLite vs PostgreSQL)         |

## Migration / Reversal Plan

### Extending the offline capability matrix as new features ship

Each new feature is evaluated against the local-first/cloud-first split at design time and given an explicit matrix entry (YES/DEPENDS/NO/DELAYED), reviewed alongside its ADR or design doc if the feature introduces a genuinely new offline behavior.

### Revisiting the ownership model for a specific entity

If an entity's ownership assignment proves wrong in practice (e.g. a field that seemed Cloud-only turns out to need local override for a real operational reason), the fix is a documented update to the Data Ownership Matrix and corresponding sync/conflict-resolution logic — never a silent switch to generic merge for that one entity.

**Trigger conditions:** A real production conflict scenario reveals the current ownership assignment doesn't match actual business needs.

## References

- Phase 0 §9 (Local-first i cloud-first granice), §10 (Offline Capability Matrix), §85 (Synthetic Technical Vertical Slice)
- `docs/architecture/local-cloud-ownership.md` (full Data Ownership Matrix, conflict resolution rules, offline capability matrix)
- `docs/architecture/sync-protocol.md` (outbox/inbox mechanics, revision management, reconnect/recovery)
- ADR-0004 (Gateway Database), ADR-0009 (Transactional Outbox and Inbox Pattern), ADR-0012 (Realtime Transport), ADR-0018 (Module/Entitlement Boundary — local entitlement enforcement)
