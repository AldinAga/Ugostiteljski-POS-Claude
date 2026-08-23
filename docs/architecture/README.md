result: Created 7 Phase 0 architecture documents in D:\Claude\Ugostiteljski POS\repo\docs\architecture\:

- system-context.md — System context with Mermaid diagram, components, integrations, data flows
- deployment-topology.md — Cloud/provider-neutral, Site Gateway OS service, POS/KDS PWA, network architecture
- domain-boundaries.md — 16 domains with write ownership, event-driven communication, outbox/inbox pattern
- local-cloud-ownership.md — Ownership matrix (Gateway owns ops, Cloud owns config, Central owns entitlement), sync rules
- runtime-list.md — 8 runtimes (Gateway, Cloud API, Cloud Worker, Admin Web, Owner Mobile, POS, KDS, Central Admin), dependencies, health endpoints
- sync-protocol.md — Gateway→Cloud outbox/ACK, Cloud→Gateway revision inbox, conflict resolution, recovery
- entitlement-architecture.md — Signed entitlement (Ed25519), verification, key rotation, offline verify, SubscriptionGuard, hard lock
