# ADR-0017: Component and Protocol Versioning

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- Frontend Team

## Context

The system consists of multiple independently deployable components (`cloud-api`, `site-gateway`, `pos-web`, `kds-web`, `owner-mobile`, and others per the monorepo layout in ADR-0002) that do not all deploy in lockstep — in particular, a Site Gateway running at a restaurant may lag behind the latest Cloud API release for some time (network access windows, staged rollout, a restaurant temporarily offline).

Phase 0 §62 ("Versioning") sets the baseline:

```text
Koristiti SemVer.

Komponente mogu imati nezavisne verzije:
cloud-api
site-gateway
pos-web
kds-web
owner-mobile

Support compatibility matrix mora biti dokumentovana.
```

Phase 0 §63 ("Protocol version") separately addresses the Gateway API/realtime protocol, which is explicitly **not** tied to component SemVer:

```text
Gateway API/realtime protocol ne vezivati samo za SemVer.

Definisati:
protocol_min
protocol_max

radi sigurnog staged update-a.
```

The distinction matters because a component's SemVer version communicates _feature/compatibility intent to humans and package tooling_, while `protocol_min`/`protocol_max` is a _runtime-checkable contract_ that lets two live processes (e.g. an older Gateway and a newer Cloud API) determine, before exchanging any real data, whether they can safely talk to each other at all — a concern SemVer alone doesn't solve for staged/rolling deployments where components are never perfectly in sync.

## Decision

### Component versioning: independent SemVer per component

Each deployable component (`cloud-api`, `site-gateway`, `pos-web`, `kds-web`, `owner-mobile`, and other apps as they're added) carries its own SemVer version, independent of the others. A breaking change in `cloud-api` does not force a version bump in `pos-web` unless `pos-web` is actually affected. This is consistent with the modular-monolith-plus-independent-frontends topology already established by ADR-0001/ADR-0002 — components are developed and can be deployed on separate cadences.

A documented **support compatibility matrix** records which component version ranges are known to interoperate (e.g. "Site Gateway ≥ 1.4.0 requires Cloud API ≥ 2.1.0"), maintained alongside release notes, so operators know which combinations are safe.

### Protocol versioning: `protocol_min` / `protocol_max`, separate from SemVer

The Gateway API / realtime protocol (the actual wire contract between Site Gateway and Cloud API — sync envelopes, realtime message shapes, entitlement payload structure) carries its own version number, independent of any component's SemVer:

- Cloud API advertises the range of protocol versions it currently supports: `protocol_min` (oldest still-supported) and `protocol_max` (newest).
- A Site Gateway declares the protocol version it speaks when it connects/syncs.
- If a connecting Gateway's protocol version falls outside `[protocol_min, protocol_max]`, the Cloud API can reject or degrade the connection explicitly (rather than the two sides silently misinterpreting each other's messages), and the operator gets a clear signal that the Gateway needs updating.
- This enables **staged rollout**: Cloud API can deploy support for a new protocol version while still accepting the previous one, giving Gateways time to update without an all-or-nothing cutover — directly serving Phase 0 §63's stated purpose ("radi sigurnog staged update-a").

### Why these are two separate axes

SemVer alone cannot express "this specific wire format is still accepted" independent of "what features/fixes are in this release" — a Cloud API could ship many SemVer-significant releases while keeping the same protocol version, or could need to change the protocol version within an otherwise-minor SemVer bump. Coupling them would force unnecessary protocol churn or hide real protocol changes behind an unrelated version number.

## Alternatives Considered

### Single unified version number across all components

**Pros:** Simpler to reason about at a glance ("everything is v2.3").

**Cons:** Forces lockstep releases even when only one component changed; doesn't fit a topology where Gateways at different restaurants can lag Cloud API by design (offline-first, staged updates).

**Verdict:** Rejected — explicitly contradicted by Phase 0 §62's "Komponente mogu imati nezavisne verzije."

### Using component SemVer as the sole protocol compatibility signal

**Pros:** One less version axis to track.

**Cons:** Explicitly rejected by Phase 0 §63; SemVer changes for reasons unrelated to wire-protocol compatibility (bug fixes, UI changes, non-protocol features), so it's an unreliable signal for "can these two processes talk to each other."

**Verdict:** Rejected — protocol compatibility needs its own explicit, runtime-checkable range.

### Calendar versioning (CalVer) instead of SemVer

**Pros:** Communicates release recency directly.

**Cons:** SemVer's major/minor/patch semantics map naturally onto compatibility signaling (breaking/feature/fix), which matters more here than release date; Phase 0 §62 specifies SemVer directly.

**Verdict:** Rejected — SemVer is the specified baseline.

## Consequences

### Positive

- Components release on independent cadences without forcing coordinated version bumps across the whole system.
- `protocol_min`/`protocol_max` gives a precise, runtime-checkable answer to "can this Gateway talk to this Cloud API" — critical for a fleet of restaurant-premise devices that update on their own schedule.
- Staged rollout of protocol changes is possible without an all-or-nothing cutover across every restaurant simultaneously.

### Negative

- Two versioning concepts (component SemVer + protocol range) to track and document, rather than one.
- The support compatibility matrix requires active maintenance — it can go stale if not updated alongside releases.
- Requires explicit protocol-version negotiation/rejection logic in the Gateway↔Cloud connection path, which is extra implementation surface beyond a naive "just call the API."

### Mitigations

| Concern                                     | Mitigation                                                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Compatibility matrix going stale            | Tied to release process — updated as part of each `cloud-api`/`site-gateway` release checklist                                               |
| Two versioning axes to track                | Clear separation of concerns documented here: SemVer = human/tooling-facing release intent, protocol range = runtime wire-compatibility gate |
| Protocol negotiation implementation surface | Built into the existing sync connection handshake (`docs/architecture/sync-protocol.md`) rather than as a separate mechanism                 |

## Migration / Reversal Plan

### Tightening or widening the supported protocol range

`protocol_min`/`protocol_max` are configuration, not code structure — Cloud API can raise `protocol_min` (dropping support for very old Gateways) or extend `protocol_max` (adding a new protocol version) as independent deploys, each accompanied by a compatibility-matrix update and, for raising `protocol_min`, advance notice to operators running older Gateway versions.

**Trigger conditions:** A new protocol version ships and old-version support is no longer needed (raise `protocol_min`); a new protocol capability is introduced (raise `protocol_max`).

### Consolidating back to a single version number

Not recommended — would reintroduce the lockstep-release problem this ADR exists to avoid. Only reconsider if the fleet of independently-versioned components collapses to effectively one (e.g. if the Gateway is retired as a separate deployable).

## References

- Phase 0 §62 (Versioning), §63 (Protocol version)
- ADR-0001 (Modular Monolith), ADR-0002 (Monorepo), ADR-0004 (Gateway Database)
- `docs/architecture/sync-protocol.md` (the connection/handshake path where protocol version would be negotiated)
