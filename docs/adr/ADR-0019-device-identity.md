# ADR-0019: Device Identity

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- Security Team

## Context

Every physical/logical device in the system — a Site Gateway, a POS terminal, a KDS display, an Owner Mobile install — needs a durable, verifiable identity distinct from any human user's identity. Phase 0 §30 already separates `Human Identity`, `Device Identity`, and `Service Identity` as three distinct authentication subjects (see ADR-0010), and Phase 0 §32-34 specify what device identity means concretely.

Phase 0 §32 ("Device identity"):

```text
Svaki:
Gateway
POS
KDS
ima stabilan device identity vezan za:
tenant
location
device_type

Browser ne bira proizvoljno tenant_id.
```

A device's identity is bound to a specific tenant and location at issuance — a device cannot later claim to belong to a different tenant simply because a browser/client sends a different `tenant_id`, which is also the device-side reinforcement of ADR-0011's tenant isolation chain.

Phase 0 §33 ("Pairing") specifies the onboarding flow:

```text
Admin generates one-time code
↓
Device enters/scans code
↓
Gateway/Cloud validates
↓
device identity issued
↓
pairing code expires

Pairing kod:
- kratko traje
- koristi se jednom
- rate-limited je
- nije authentication posle pairing-a
```

Phase 0 §34 ("Gateway ↔ Cloud auth") specifies how an issued device identity is actually authenticated on the wire, rejecting a single shared long-lived key:

```text
Ne koristiti jedan trajni API key za sve lokale.

Preporuka:
- per-device credential
- certificate ili signed machine credential
- rotacija
- revoke

Razmotriti mTLS ako deployment model to praktično podržava.
```

Phase 1 §34 ("Device Registry u Phase 1") defines the concrete field set the Device Registry persists:

```text
device_id
tenant_id
location_id
device_type
station_id optional
name
platform
app_version
last_seen_at
last_ip optional
status
capabilities
registered_at
revoked_at
```

with device types: `POS`, `KDS`, `SITE_GATEWAY`, `BACKOFFICE_TERMINAL`, `PRINT_AGENT`, `OWNER_MOBILE`.

`docs/architecture/local-cloud-ownership.md` records the ownership split: **Devices** and **Device Identity / Pairing** are Cloud (Central)-owned, synced to Gateway via revision sync — "Cloud vodi registar, Gateway ima lokalni cache" (Cloud owns the registry; the Gateway holds a local cache) — and pairing codes are validated centrally while the resulting identity is issued locally ("Pairing kod se validira u cloud-u, identity se izdaje lokalno").

## Decision

### Device Registry as the authoritative source

The Cloud-owned Device Registry (Phase 1 §34 field set above) is the single source of truth for device identity across the fleet. Every Gateway, POS, KDS, Backoffice terminal, Print Agent, and Owner Mobile install is represented as a row keyed by `device_id`, scoped to exactly one `tenant_id` + `location_id` (or tenant-only, for devices not tied to a specific location) at issuance, per Phase 0 §32. The Gateway maintains a local cache of the devices relevant to its own location, synced via the Cloud → Gateway revision sync path (`docs/architecture/sync-protocol.md` §3).

### Pairing flow governs how identity is issued

New devices are onboarded exclusively through the one-time-code pairing flow (Phase 0 §33): an admin generates a short-lived, single-use, rate-limited pairing code; the device presents it; Gateway/Cloud validates it; a device identity is issued and the code immediately expires. The pairing code itself is never reusable as an ongoing authentication credential (Phase 0 §33: "nije authentication posle pairing-a") — it only bootstraps the exchange that produces the actual device credential.

### Per-device credentials, not a shared API key

Once paired, each device authenticates using its own credential — not a single shared secret used across every restaurant, consistent with Phase 0 §34 and ADR-0010's device authentication design (client-credentials-style flow, per-device `client_id`/`client_secret` or signed machine credential). Credentials support rotation and individual revocation without affecting any other device. mTLS is considered where the deployment model practically supports it (per Phase 0 §34), as an additional transport-level identity layer on top of the credential itself.

### Device state and lifecycle

The registry tracks `status` (e.g. active/revoked), `last_seen_at` (heartbeat, feeding the `device heartbeat` observability metric per ADR-0015), `capabilities` (used by `ModuleAccessResolver`'s `DEVICE_NOT_SUPPORTED` check per ADR-0018/Phase 1 §56), and `revoked_at`. Revocation is propagated to the Gateway via the same Cloud → Gateway revision sync used for other centrally-owned data (`sync-protocol.md`'s `device_revoked` event type), and per the offline capability matrix (`local-cloud-ownership.md` §6), device revoke is a **DELAYED** operation — it takes effect at the Gateway's next inbox sync, not instantaneously if the Gateway is currently offline.

### Device identity is not a substitute for user session identity

Per Phase 0 §30, a POS operator PIN is a local unlock mechanism layered on top of device identity — it is not itself a device or session identity, and does not replace the device's own credential-based authentication with Cloud/Gateway.

## Alternatives Considered

### Single shared API key per tenant (or globally) for all devices

**Pros:** Simplest possible implementation; no per-device provisioning flow needed.

**Cons:** Explicitly rejected by Phase 0 §34; a single compromised key exposes every device at a tenant (or worse, globally); no way to revoke one device without rotating and redistributing to all others.

**Verdict:** Rejected outright.

### Client self-declares its `tenant_id`/`device_type` at connect time

**Pros:** No registry lookup needed on each request.

**Cons:** Explicitly rejected by Phase 0 §32 ("Browser ne bira proizvoljno tenant_id"); trivially spoofable, defeats the tenant isolation chain in ADR-0011.

**Verdict:** Rejected — identity must be resolved server-side from the issued credential, never client-asserted.

### Long-lived, manually-distributed device certificates (no pairing flow)

**Pros:** No pairing-code infrastructure needed.

**Cons:** Manual certificate distribution to restaurant-premise hardware doesn't scale operationally and has no natural expiry/rate-limiting story equivalent to a one-time pairing code; harder to onboard non-technical restaurant staff.

**Verdict:** Rejected in favor of the one-time-code pairing flow (Phase 0 §33), which is designed for exactly this operational context.

## Consequences

### Positive

- Every device action is traceable to a specific, revocable identity — critical for the audit and tenant-isolation requirements (ADR-0011, Phase 1 §43).
- Compromise of one device's credential doesn't cascade to others (no shared secret).
- Pairing flow is usable by non-technical restaurant staff (scan/enter a short code) without exposing long-lived secrets during onboarding.
- Device capability data (from the registry) feeds directly into `ModuleAccessResolver`'s device-support check (ADR-0018).

### Negative

- Revocation is not instantaneous for an offline Gateway — a revoked device could theoretically continue operating locally until the Gateway's next sync (documented, accepted risk given the offline-first design).
- Per-device credential issuance/rotation is more operational machinery than a single shared key.
- The pairing flow adds a UX step to device onboarding compared to just typing in a static key.

### Mitigations

| Concern                                        | Mitigation                                                                                                                                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delayed revocation while offline               | Documented, accepted trade-off of offline-first design (`local-cloud-ownership.md` §6); revocation still applies at next sync, and local entitlement/module checks provide additional layered defense |
| Operational overhead of per-device credentials | Automated via the pairing flow rather than manual distribution                                                                                                                                        |
| Pairing code security                          | Short TTL, single-use, rate-limited (Phase 0 §33)                                                                                                                                                     |

## Migration / Reversal Plan

### Adding mTLS on top of existing per-device credentials

1. Provision device-specific certificates during (or shortly after) the pairing flow.
2. Configure Gateway↔Cloud connections to require mTLS in addition to the existing credential.
3. Roll out per-device, monitored via the device heartbeat metric to catch devices that fail to upgrade.

**Trigger conditions:** Deployment model is confirmed to practically support mTLS (Phase 0 §34's stated condition); a security review raises the bar for transport-level device identity.

### Revoking a compromised device fleet-wide

Set `status = revoked` / `revoked_at` in the Device Registry; the change propagates via the standard Cloud → Gateway revision sync (`device_revoked` event), applying at each affected Gateway's next inbox sync.

## References

- Phase 0 §30 (Authentication granice), §32 (Device identity), §33 (Pairing), §34 (Gateway ↔ Cloud auth)
- Phase 1 §34 (Device Registry u Phase 1)
- `docs/architecture/local-cloud-ownership.md` §2 (Data Ownership Matrix — Devices, Device Identity/Pairing), §6 (Offline Capability Matrix — device revoke DELAYED)
- `docs/architecture/sync-protocol.md` §3.6 (`device_revoked` payload type)
- ADR-0010 (Authentication Strategy), ADR-0011 (Tenant Isolation), ADR-0015 (Observability — device heartbeat), ADR-0018 (Module/Entitlement Boundary — device capability check)
