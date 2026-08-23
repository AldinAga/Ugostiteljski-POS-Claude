# ADR-0018: Module Access / Entitlement Boundary

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- Product

## Context

Two distinct concerns are frequently conflated in feature-gated SaaS systems and must be kept structurally separate here:

- **Entitlement**: whether a tenant has commercial/contractual _right_ to use a module (a plan/subscription question, owned by the Central Subscription Platform).
- **Module access decision**: whether a given request, at a given moment, from a given user/device/location, is actually _allowed_ to use that module right now — which folds entitlement together with platform safety blocks, tenant/location-level toggles, RBAC permissions, and device capability.

Phase 0 §39 states this distinction directly:

```text
Ne mešati:
Feature Flag
sa:
Commercial Entitlement

Feature flag služi rolloutu/eksperimentu.
Entitlement govori da li korisnik ima pravo na modul.
Oba mogu blokirati funkciju, ali nisu isti sistem.
```

`docs/architecture/entitlement-architecture.md` already documents the entitlement half of this system in detail: the signed entitlement payload shape, Ed25519 signing/verification by the Central Subscription Platform, key rotation, offline verification rules, clock-rollback protection, the `SubscriptionGuard` contract, and the `ModuleAccessResolver` contract stub. This ADR does not duplicate that document — it records the _boundary decision_ (why these are two separate components with two separate contracts) and cross-references the detailed mechanics there and in Phase 1 §9/§56.

Phase 1 §9 ("ModuleAccessResolver") specifies it as the single authority for computing effective module state:

```text
ModuleAccessResolver
  resolve(tenantId, moduleKey, context) -> ModuleDecision
  resolveMany(tenantId, moduleKeys, context) -> ModuleDecision[]
  canUse(tenantId, moduleKey, context) -> bool
  explain(tenantId, moduleKey, context) -> ModuleDecision
```

with the explicit rule: "Ne dozvoliti da svaki controller sam piše svoja feature flag pravila" — no controller is allowed to hand-roll its own module-gating logic; there is exactly one resolver.

Phase 1 §56 gives the reference decision algorithm (reproduced in full below since it is the concrete shape of the boundary):

```text
function resolveModuleAccess(context, moduleKey):
    module = registry.get(moduleKey)

    if platformPolicy.blocks(moduleKey):
        return disabled(PLATFORM_SAFETY_BLOCK)

    subscription = subscriptionGuard.inspect(context.tenantId)
    if not subscription.isBusinessAccessAllowed:
        return disabled(subscription.reason)

    if not module.existsInInstalledVersion:
        return disabled(MODULE_NOT_INSTALLED)

    entitlement = entitlementProjection.get(context.tenantId, moduleKey)
    if not entitlement.allowed:
        return disabled(entitlement.reason)

    for dependency in module.hardDependencies:
        depDecision = resolveModuleAccess(context, dependency)
        if not depDecision.enabled:
            return disabled(MODULE_DEPENDENCY_DISABLED)

    tenantSetting = tenantSettings.get(context.tenantId, moduleKey)
    if tenantSetting.localEnabled == false:
        return disabled(MODULE_DISABLED_BY_TENANT_ADMIN)

    if context.locationId:
        locationSetting = locationSettings.get(context.locationId, moduleKey)
        if locationSetting.localEnabled == false:
            return disabled(MODULE_DISABLED_AT_LOCATION)

    if context.userId and not permissions.allow(context.userId, moduleKey, context.requestedAction):
        return disabled(USER_PERMISSION_DENIED)

    if context.deviceId and not deviceCapabilities.support(context.deviceId, moduleKey):
        return disabled(DEVICE_NOT_SUPPORTED)

    return enabled()
```

Note that `subscriptionGuard.inspect(...)` and `entitlementProjection.get(...)` appear as _inputs_ to this algorithm — `ModuleAccessResolver` calls into `SubscriptionGuard`/the entitlement layer, it does not reimplement entitlement logic itself. This is the structural boundary this ADR records.

## Decision

We maintain **two distinct components with two distinct contracts**, composed together rather than merged:

### SubscriptionGuard — commercial/entitlement authority

Documented in full in `docs/architecture/entitlement-architecture.md` §6. Answers: "is this tenant's subscription in a state that allows business access at all, and what does the signed entitlement say about this specific module?" Its contract:

```typescript
interface SubscriptionGuard {
  check(context: GuardContext): GuardResult;
}
```

`SubscriptionGuard` is backed by the cryptographically signed `EntitlementSnapshot` (Ed25519-signed by the Central Subscription Platform, verified offline by the Gateway per `entitlement-architecture.md` §3, §5) — it is the only component that reasons about subscription status, `valid_until` hard-lock boundaries, and signed feature entitlements.

### ModuleAccessResolver — the single module-access decision authority

Documented in full in `docs/architecture/entitlement-architecture.md` §7 and Phase 1 §9/§56. Answers: "given entitlement says yes, is this specific request (this tenant, this location, this user, this device, right now) actually allowed to use this module?" Its contract:

```typescript
interface ModuleAccessResolver {
  resolve(params: ResolveParams): ModuleAccessResult;
}
```

It composes, in the fixed order shown in Phase 1 §56: platform safety block → `SubscriptionGuard`/entitlement → module installation/dependency graph → tenant-level toggle → location-level toggle → RBAC permission → device capability. Every module-gated code path in the system (Cloud API endpoints, Web Backoffice route guards, POS/KDS pre-flight checks, Owner Mobile, Site Gateway local enforcement, background jobs — the seven enforcement points listed in `entitlement-architecture.md` §6.2) calls `ModuleAccessResolver`, never `SubscriptionGuard` directly for module-specific questions, and never its own bespoke feature-flag logic.

### Feature flags are a separate, third system

Per Phase 0 §39, rollout/experiment feature flags are not routed through `ModuleAccessResolver`/`SubscriptionGuard` at all — they are a distinct mechanism for engineering-controlled rollout, not commercial entitlement. A module can be blocked by either system, but they are never merged into one flag table, to keep "is this a commercial decision" and "is this an engineering rollout decision" independently auditable.

### Why not merge SubscriptionGuard into ModuleAccessResolver

Keeping them separate lets each evolve independently: `SubscriptionGuard`'s correctness depends on cryptographic signature verification and offline clock-rollback handling (security-critical, changes rarely); `ModuleAccessResolver`'s correctness depends on tenant/location toggle state and RBAC, which change far more often and are business-logic-driven rather than security-critical. A bug in tenant-toggle logic should never be able to bypass entitlement verification, and vice versa — the layered composition in Phase 1 §56's algorithm enforces that a `disabled()` from any earlier stage short-circuits the rest.

## Alternatives Considered

### Single merged "AccessResolver" handling both entitlement and module toggles

**Pros:** One component, one contract, less to compose.

**Cons:** Mixes security-critical cryptographic verification logic with frequently-changing business toggle logic in one place, increasing the blast radius of any bug and making the entitlement-verification code harder to audit in isolation; contradicts the explicit separation already documented in `entitlement-architecture.md` and Phase 1 §9/§56's algorithm, which treats `subscriptionGuard`/`entitlementProjection` as external inputs to the resolver, not internal logic.

**Verdict:** Rejected.

### Let each controller implement its own module-gating check

**Pros:** No shared abstraction to design/maintain.

**Cons:** Explicitly rejected by Phase 1 §9 ("Ne dozvoliti da svaki controller sam piše svoja feature flag pravila"); would fragment the seven enforcement points into inconsistent, individually-buggy implementations of the same decision.

**Verdict:** Rejected.

## Consequences

### Positive

- Exactly one place (`ModuleAccessResolver`) computes effective module access; every enforcement point gets identical, auditable behavior.
- Entitlement verification (security-critical, cryptographic) stays isolated in `SubscriptionGuard`/the entitlement layer, reducing the surface area that needs security review.
- `ModuleDecision`/`GuardResult` reason codes (`PLATFORM_SAFETY_BLOCK`, `MODULE_DISABLED_BY_TENANT_ADMIN`, `ENTITLEMENT_EXPIRED`, etc.) give the frontend and support tooling precise, machine-readable explanations rather than an opaque "access denied."

### Negative

- Two contracts to keep in sync conceptually (a change to entitlement payload shape may require updating both `SubscriptionGuard`'s consumption of it and `ModuleAccessResolver`'s composition logic).
- Requires discipline across seven distinct enforcement surfaces (Cloud API, Web Backoffice, POS, KDS, Owner Mobile, Site Gateway, background jobs) to actually call the resolver rather than reimplementing checks.

### Mitigations

| Concern                                                             | Mitigation                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Enforcement points bypassing the resolver                           | Enforced via code review + the module Definition of Done (Phase 1 §54), which requires resolver integration for any new module |
| Recursive dependency-graph evaluation cost (Phase 1 §56 notes this) | Registry and entitlement projection cached with controlled invalidation (Phase 1 §57 cache invalidation)                       |

## Migration / Reversal Plan

Not applicable as a reversal — this is a foundational architectural boundary referenced by every module going forward. Changes to the composition order or contract shapes would be handled as a versioned update to `entitlement-architecture.md` and this ADR together, not a reversal.

## References

- Phase 0 §39 (Feature Flag vs Entitlement)
- Phase 1 §9 (ModuleAccessResolver), §10 (Enforcement — gde se modul mora proveravati), §56 (Primer finalnog decision algoritma), §57 (Cache invalidation)
- `docs/architecture/entitlement-architecture.md` (full mechanics: signed entitlement payload, signing/verification, key rotation, offline verification, `SubscriptionGuard`/`ModuleAccessResolver` contracts)
- ADR-0009 (Outbox/Inbox — entitlement/policy delivery via sync), ADR-0011 (Tenant Isolation), ADR-0019 (Device Identity)
