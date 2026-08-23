# ADR-0014: Deployment

## Status

Accepted (provider-neutral requirements and no-Kubernetes-for-V1 decision); specific cloud provider selection is **PROPOSED**, not yet decided

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- DevOps/Infrastructure

## Context

The Cloud API, Cloud Worker, and supporting services need a deployment target. Phase 0 §74 ("Cloud deployment") specifies provider-neutral infrastructure requirements without committing to a specific vendor:

```text
Provider-neutral requirements:
- container runtime
- managed PostgreSQL
- Redis
- object storage
- TLS
- secrets
- load balancer
- monitoring
- automated backup

Cloud provider zaključati ADR-om.
```

The last line is explicit: the cloud provider itself is to be "locked in" (`zaključati`) by a _future_ ADR — meaning at the time of this Phase 0 remediation, provider selection is not yet a made decision, only a requirement that one be made and documented later.

Phase 0 §75 ("Kubernetes odluka") separately settles the orchestration question for V1:

```text
Ne uvoditi Kubernetes na početku ako nije potreban.
Nikada local Kubernetes u restoranu za Gateway V1.
To bi nepotrebno povećalo support kompleksnost.
```

This is a firm decision (not proposed): no Kubernetes at the outset unless genuinely needed, and **never** local Kubernetes for the Site Gateway in restaurants — running an orchestrator on-premise in a restaurant would add support complexity disproportionate to the Gateway's role as a single-site local authority (ADR-0004).

## Decision

### Accepted: provider-neutral infrastructure shape

Regardless of which specific cloud vendor is eventually selected, the Cloud API/Worker deployment must provide:

| Requirement        | Purpose                                                                            |
| ------------------ | ---------------------------------------------------------------------------------- |
| Container runtime  | Deploy `cloud-api`/`cloud-worker` as containers, portable across providers         |
| Managed PostgreSQL | Primary datastore (ADR-0003); avoid operating PostgreSQL HA/backup by hand         |
| Redis              | BullMQ background jobs (ADR-0013), token blocklists (ADR-0010)                     |
| Object storage     | S3-compatible storage for tenant assets, exports, diagnostic bundles (Phase 0 §76) |
| TLS                | All external traffic encrypted in transit                                          |
| Secrets management | No secrets in source control or plain env files in production (Phase 0 §59)        |
| Load balancer      | Distributes traffic across API/Worker instances                                    |
| Monitoring         | Feeds the observability baseline (ADR-0015)                                        |
| Automated backup   | Required for the database migration policy's backup/restore guarantees (ADR-0016)  |

### Accepted: no Kubernetes for V1

- Cloud-side deployment does not require a Kubernetes control plane at V1 scale; a simpler container runtime (e.g. a managed container service) satisfies the requirements above without the operational overhead of running/upgrading a cluster.
- The Site Gateway, which runs on-premise in each restaurant (ADR-0004), **never** runs Kubernetes, in any version. This is a permanent constraint, not a V1-only one — a restaurant-premise device fleet is not an environment where cluster orchestration support burden is acceptable.
- This decision can be revisited for the _cloud_ side if genuine scaling/operational needs emerge (see Migration/Reversal Plan); the Gateway constraint does not expire.

### Proposed: cloud provider selection

No specific provider (AWS, Azure, GCP, or other) is selected as of this ADR. Per Phase 0 §74's explicit instruction, provider selection is deferred to a dedicated future ADR once the provider-neutral requirements above are validated against the finalists' managed-service offerings (managed Postgres, managed Redis, S3-compatible storage, container runtime, secrets, monitoring). This ADR's Status will be updated (or a successor ADR issued) once that decision is made.

## Alternatives Considered

### Kubernetes from day one (cloud side)

**Pros:** Industry-standard orchestration; easier eventual multi-cloud portability; rich ecosystem for autoscaling, service mesh, etc.

**Cons:** Explicitly rejected by Phase 0 §75 as unnecessary complexity at V1 scale; requires dedicated platform engineering investment (cluster upgrades, RBAC, networking) disproportionate to a small-to-medium team (per ADR-0001's stated team-size constraint).

**Verdict:** Rejected for V1. May be revisited later if the modular monolith's extraction-to-microservices path (ADR-0001) and independent scaling needs justify it.

### Kubernetes for the Site Gateway

**Pros:** Consistent tooling with a hypothetical cloud-side Kubernetes deployment.

**Cons:** A restaurant is not a datacenter — running an orchestrator on unattended, restaurant-premise hardware would require support capabilities the business does not have; explicitly and permanently rejected by Phase 0 §75 ("Nikada local Kubernetes u restoranu za Gateway V1").

**Verdict:** Rejected permanently, not just for V1.

### Committing to a specific cloud provider now

**Pros:** Removes ambiguity; lets infrastructure-as-code work begin immediately against one vendor's APIs.

**Cons:** Phase 0 §74 explicitly frames this as a decision to be made via its own ADR, after the provider-neutral requirements are validated; committing prematurely risks a choice not grounded in an actual comparison.

**Verdict:** Deferred — tracked as PROPOSED in this ADR pending that future decision.

## Consequences

### Positive

- Infrastructure requirements are portable: the team can evaluate/switch providers without an application rewrite, since nothing in the app depends on provider-specific APIs beyond the provider-neutral service categories listed.
- Avoids premature operational complexity (no cluster to run) while the team and traffic are still small.
- The Gateway's no-Kubernetes-ever rule keeps restaurant-premise support simple and predictable.

### Negative

- Provider selection remains an open item — infrastructure-as-code and cost planning cannot fully finalize until it's made.
- "Provider-neutral" requirements still need a concrete implementation per provider (e.g. "managed PostgreSQL" means different specific services on different providers), so some provider-specific tuning will be needed once selected.

### Mitigations

| Concern                                    | Mitigation                                                                                                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open provider decision blocking infra work | Provider-neutral requirements list above is concrete enough to begin infra-as-code design in parallel; only vendor-specific resource names/APIs are blocked |
| Future migration cost if provider changes  | Container runtime + managed-service categories (not vendor-specific APIs) keep switching cost bounded                                                       |

## Migration / Reversal Plan

### Adopting Kubernetes on the cloud side later

If the modular monolith is split into independently-scaled services (ADR-0001's extraction trigger conditions) or traffic genuinely requires orchestration-level autoscaling/service-mesh capabilities:

1. Containerize services are already container-runtime-compatible per this ADR's baseline requirement — no rework needed at the container level.
2. Stand up a managed Kubernetes offering from the selected provider.
3. Migrate services incrementally, starting with the highest-scaling-need module.

**Trigger conditions:** Module extraction to independently-scaled services (ADR-0001); traffic/operational needs that a simpler container runtime cannot satisfy.

### Locking in the cloud provider

1. Evaluate finalist providers against the provider-neutral requirement list.
2. Issue a successor ADR (or update this one) recording the decision and rationale.
3. Update infrastructure-as-code to target the selected provider's specific managed services.

**Trigger conditions:** Business/infrastructure readiness to commit; typically before production launch.

## References

- Phase 0 §74 (Cloud deployment), §75 (Kubernetes odluka), §76 (Object storage)
- ADR-0001 (Modular Monolith — extraction trigger conditions), ADR-0003 (Cloud Database), ADR-0004 (Gateway Database), ADR-0009 (Outbox/Inbox — Redis usage), ADR-0013 (Background Jobs — Redis/BullMQ), ADR-0015 (Observability), ADR-0016 (Migration Policy — backup requirements)
