# ADR-0021: Field Device Update Mechanism

## Status

Accepted (2026-09-21) — implemented: Site Gateway `UpdateManager` core mechanics, the central `update_channel`/staged-rollout data model, the periodic `UpdateWorker` scheduler, and a real `ReconciliationPreconditionGate` (blocks on pending fiscal documents and low disk space) are all wired end-to-end and committed. Remaining follow-up: `deviceUpdateChannelVersions` is still a manually-set stand-in for "latest version per channel" — a real release-manifest feed (build pipeline publishes signed bundles + manifests to object storage, updates this table automatically) has not been built.

## Date

2026-09-21

## Izmenjeno (2026-12-08)

Koraci 7–9 ispod (restart servisa, provera spremnosti, rollback) su ostali kao cilj, ali su realizovani drugačije nego što je prvobitno pisalo. Tekst ispod je istorija i ne menja se. Za Windows instalaciju važi ovo (izvor: `docs/superpowers/plans/2026-12-08-gateway-update-on-winsw.md`, kod u `apps/site-gateway/src/update/`):

- Servis je WinSW (`UgostiteljskiPOS-Gateway`, `NT AUTHORITY\LocalService`), ne `node-windows`. Zavisnost `node-windows` više nije u kodu updatera; `NodeWindowsServiceController` je uklonjen.
- Updater ne zaustavlja i ne pokreće servis sam (LocalService to ne sme, a `NET STOP` bi ugasio sopstvenog domaćina). Posle zamene `current` junction-a proces izlazi sa kodom 75 (`RESTART_EXIT_CODE`, `src/core/shutdown.ts`), a WinSW akcije oporavka (`failureflag 1`, restart posle 5/10/60 s) podižu servis.
- Pošto novu verziju proverava tek novi proces, pre `installVersion` se atomski upisuje marker `data/update-pending.json` (`from`, `to`, `bootCount`, `deadline`; rok 5 minuta). Redosled: marker, `installVersion`, izlaz 75.
- Tačka pokretanja servisa je `current\dist\boot.js`, ne `main.js`. `boot.js` (`src/update/guarded-start.ts`) radi pre učitavanja aplikacije, pa se i nova verzija koja ne može da učita module broji i vraća.
- Pri svakom startu `boot.js` povećava `bootCount`. Rollback (`current` nazad na `from`, brisanje markera, ponovo izlaz 75) nastaje kad `bootCount` pređe 3, kad se `main.js` ne može učitati, ili kad `/health/ready` ne prođe do roka. Uspeh briše marker, upisuje `UPDATE_CURRENT_VERSION` u `.env` i briše stare verzije (zadržava se 5). Neuspeo rollback ne ulazi u petlju: marker se briše i gateway ostaje na novoj verziji uz zapis u log.
- Update paket nije samo `dist/` + `package.json`: `installVersion` traži i `node_modules`, `web/pos` i `web/kds`. Paket pravi `node installer/build.mjs --update-zip` (bez privatnog ključa; potpis je zaseban korak). Preduslov za disk je 3x veličina paketa, a neuspelo merenje odlaže update.
- Nije rešeno (odluke vlasnika): ko drži Ed25519 privatni ključ i potpisuje manifeste, cloud-api ruta `/updates/...`, rotacija po `keyId`. Rollback preko Windows servisa nije proveren na pravom računaru (M16 u `docs/runbooks/gateway-setup-manual-checklist.md`).

## Owners

- Technical Lead
- Site Gateway / Infrastructure Team

## Context

Phase 8 §25 ("Remote Update System") and §14 ("Site Gateway Packaging") require a way to push new Site Gateway versions to restaurant-premise hardware, with signed artifacts, staged rollout, and a maintenance-window-aware update flow that never restarts a device mid-shift. Today:

- `apps/site-gateway` is packaged by `UgostiteljskiPOS-Gateway-Setup.exe` as a WinSW Windows service. The installer deploys a private Node runtime and the versioned `installs/<version>` plus `current` layout. (Written 2026-09-21; the update restart has since been implemented as exit code 75 with a recovery restart, see "Izmenjeno (2026-12-08)" above.)
- `.github/workflows/release.yml` already builds, cosign-signs, and generates an SBOM for `cloud-api`/`site-gateway`/`cloud-worker` container images pushed to GHCR — but Site Gateway does not run as a container in a restaurant (ADR-0014 explicitly forbids Kubernetes there, and a bare Docker daemon requirement on unattended restaurant hardware carries similar support burden).
- The central platform (Phase 7) already has a `Device` registry (`apps/cloud-api/src/modules/central-admin/central-device.*`) tracking `app_version` per device and a heartbeat channel — the data model for "what version does this Gateway run" already exists; nothing consumes it to trigger an update.
- There is no code anywhere that checks for a new version, downloads it, verifies a signature, or restarts the service. An earlier audit (2026-09) confirmed this explicitly: `grep -r "update.?check|autoUpdate|UpdateManager"` across `apps/site-gateway/src` returns nothing.

A restaurant's Site Gateway is unattended hardware with no IT staff on-site. Every update must be safe to apply with zero human intervention at the restaurant, and safe to leave un-applied indefinitely if something goes wrong — per ADR-0020 (Offline Architecture) and Phase 1 §19, the Gateway must keep running on its last-known-good state if anything about a remote operation is ambiguous.

## Decision

### Accepted: reuse the existing release pipeline's artifacts, add a Gateway-native update path (not a container)

The Site Gateway stays a native Windows-service process (ADR-0006's runtime decision, ADR-0014's no-Kubernetes-on-premise rule — both unchanged). Update distribution is layered on top of the artifact pipeline that already exists for it, not a new one:

```text
release.yml (existing)
  → builds + cosign-signs + SBOMs a site-gateway image
      ↓ (NEW)
  → also packages a native Windows update bundle (zip: dist/ + package.json + a manifest.json)
  → signs the bundle with the SAME entitlement-signing keypair pattern (Ed25519, ADR-0009/ADR-0019) —
    NOT cosign/Sigstore, because the update agent runs on a restaurant PC with no OIDC/Sigstore
    trust chain available; it only needs to verify against a public key it already ships with,
    exactly like EntitlementService/EntitlementSigner already does for entitlement snapshots.
  → publishes the bundle + manifest to object storage under a channel prefix:
      updates/{channel}/site-gateway/{version}/bundle.zip
      updates/{channel}/site-gateway/{version}/manifest.json
    channel ∈ { internal, pilot, stable } per Phase 8 §22
```

### Accepted: a new `UpdateManager` module inside Site Gateway

```text
apps/site-gateway/src/update/
  update-manager.service.ts   — orchestrates the flow below
  update-manifest.ts          — typed manifest schema + Ed25519 verify (reuses
                                 apps/cloud-api's signing primitives via a shared
                                 packages/ helper, not a re-implementation)
  update-installer.ts         — atomic swap + rollback
```

Flow, matching Phase 8 §25's ten numbered steps:

```text
1.  Periodic check (default: every 6h, jittered) against
    GET /central/devices/:id/update-channel on the central API — returns
    { channel, latestVersion, manifestUrl } for THIS device's assigned channel.
2.  If latestVersion > running version: fetch manifest.json.
3.  Verify manifest signature against the Gateway's baked-in public key
    (rotation follows ADR-0019's device-identity key rotation pattern).
4.  Download bundle.zip; verify its SHA-256 against the (now-trusted) manifest.
5.  Save the CURRENT install directory as a versioned backup
    (installs/{current-version}/) before touching anything — this is the
    rollback target, not a git checkout or a re-download.
6.  Preconditions gate (Phase 8 §27): refuse to proceed if:
      - an active payment/fiscal reconciliation is in flight (query the
        existing reconciliation tables — do not invent a new "busy" flag).
      - disk space < 2x the bundle size.
      - outside the configured maintenance window AND not manually approved
        (Owner/Admin can force-approve via central-admin-web's device panel).
7.  Install: extract to installs/{new-version}/, swap a `current` symlink/
    junction (same mechanism Windows service installers already use), restart
    the Windows service.
8.  Post-install health check: hit the Gateway's own /ready within a
    bounded timeout (reuses the health endpoints ADR-0015/Phase 8 already
    require).
9.  FAIL → automatic rollback: swap `current` back to the saved backup
    directory, restart, re-check health, report FAILED to central API.
    SUCCESS → report SUCCEEDED, prune backups older than N versions.
10. Central API records the outcome against the Device row (existing
    heartbeat/ack pattern from ADR-0019, same shape as entitlement ACK).
```

### Accepted: staged rollout is a central-admin-web concern, not a Gateway concern

The Gateway only ever asks "what channel am I on, what's latest for it" — it has no opinion about percentages. Staged rollout (Phase 8 §23: internal → pilot → 5% → 25% → 50% → 100%) is implemented centrally by which devices are assigned to which channel/cohort in the `Device` table, exactly the same pattern `docs/runbooks/staged-rollout-canary.md` already documents for the cloud side. No new mechanism to design — the same governance model is reused for edge devices.

### Accepted: POS/KDS clients need no separate update mechanism

`pos-web`/`kds-web` are browser-based PWAs (ADR-0006) served by the Site Gateway's reverse proxy. Updating them is: ship new static assets with the next Site Gateway release, cache-bust via the existing build hash in the asset filenames. There is no separate "POS update agent" to build — the Gateway's own update, above, carries them.

### Deferred: Owner Mobile app updates

`owner-mobile` (Expo/React Native) uses the app stores' own update mechanisms (Expo EAS Update for JS-only changes, App Store/Play Store review for native changes) — this is a solved problem outside this ADR's scope and needs no bespoke pipeline.

## Alternatives Considered

### Docker + registry pull on the Gateway

**Pros:** Reuses the exact same cosign/SBOM pipeline already built for `cloud-api`/`cloud-worker`; one artifact format for everything.

**Cons:** Requires a Docker daemon running on unattended restaurant hardware — a new failure mode (daemon crashes, disk pressure from image layers) with no on-site IT to diagnose it; directly in tension with ADR-0014's "no orchestration complexity on-premise" reasoning, which this ADR treats as extending to "no container runtime dependency" for the same support-burden reason.

**Verdict:** Rejected. The native-process model (ADR-0006) stays; only the artifact/signing layer is shared with the container pipeline, not the runtime.

### A generic OTA framework (Squirrel.Windows, electron-updater, etc.)

**Pros:** Battle-tested, handles delta patches, less code to write ourselves.

**Cons:** Those tools assume an Electron/desktop-app shape; Site Gateway is a headless Node service, not a windowed app, so the parts of those tools that matter (auto-restart, silent install) don't map cleanly, and the parts that don't matter (UI update prompts) are dead weight. The signature-verification and precondition-gating logic (step 6 above) is domain-specific to this codebase's reconciliation/fiscal state anyway and would need to be custom regardless of the packaging tool.

**Verdict:** Rejected for V1. A future migration to one of these (see Migration/Reversal Plan) is possible if the custom `UpdateManager` proves to be more maintenance than it saves.

### Manual update only (status quo)

**Pros:** Zero new code.

**Cons:** Already the documented top operational risk once the tenant fleet grows past a handful of pilot restaurants — every security fix or bug fix requires physical/remote-desktop access to each site.

**Verdict:** Rejected as a permanent state; acceptable only for the pilot phase while this ADR's mechanism is being built.

## Consequences

### Positive

- No new artifact pipeline to build from scratch — extends `release.yml`, which is already reviewed and (per its own honesty note) awaiting its first real run.
- Signature verification reuses the exact Ed25519 pattern already proven for entitlement snapshots (ADR-0009/ADR-0019) — same trust model, same key-rotation story, no new cryptographic design surface.
- Rollback-by-directory-swap is simple enough to reason about under Phase 8's "no silent corruption" principle: a failed update is always recoverable without physical access.
- Staged rollout reuses the existing Device/channel data model — no new central-admin-web concept.

### Negative

- New attack surface: the Gateway now fetches and executes code from the network on a schedule. Mitigated by signature verification (step 3) and checksum verification (step 4) before anything is extracted, but this is a real increase in blast radius for a compromised signing key — the signing key's protection (ADR-0019's key-rotation/storage story) becomes even more critical.
- The precondition gate (step 6) needs real integration with reconciliation/fiscal state, which does not currently expose a single "is anything in flight" query — some plumbing work is needed there, not just in the update module itself.
- Testing this end-to-end requires a real Windows service host; CI can unit-test the manifest/signature/rollback logic but cannot fully exercise the service-swap-and-restart step without a Windows runner (GitHub Actions has `windows-latest` runners available for this).

### Mitigations

| Concern                                            | Mitigation                                                                                                                                                                                                                                   |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compromised signing key                            | Same key-rotation procedure as entitlement signing (ADR-0019); a compromised key is revoked by rotating the Gateway's trusted-public-key set, same mechanism already designed for entitlements.                                              |
| Update during active shift                         | Precondition gate (step 6) + maintenance-window default + manual owner override — never silently applied during business hours unless explicitly approved.                                                                                   |
| Bad release bricking the fleet                     | Staged rollout (internal → pilot → 5% → ...) + automatic health-check rollback (steps 8-9) bound the blast radius to the current stage before it advances.                                                                                   |
| No Windows CI runner available in this environment | GitHub Actions' hosted `windows-latest` runner covers this without new infrastructure; local development can still unit-test the pure logic (manifest parsing, signature verification, precondition evaluation) without a real service swap. |

## Migration / Reversal Plan

### If the custom UpdateManager proves too costly to maintain

1. The manifest/signing format is intentionally simple (JSON + detached Ed25519 signature) — a future migration to a framework like `electron-updater`'s generic provider model can consume the same manifest shape with minimal translation.
2. The channel/staged-rollout data model lives centrally (Device table), not in the update client, so it survives a client-side rewrite untouched.

### If Docker-on-Gateway is revisited later

1. Requires first revisiting ADR-0014's on-premise-orchestration-complexity stance — not a unilateral change to this ADR alone.
2. The signing/manifest layer this ADR establishes is transport-agnostic (it signs a bundle, not specifically a zip) and could wrap an OCI image reference instead with moderate rework.

**Trigger conditions:** Fleet size and update frequency grow enough that manual precondition-gate maintenance becomes the bottleneck, or restaurant-premise hardware standardizes on something Docker-capable with on-site support.

## References

- Phase 8 §14 (Site Gateway Packaging), §15 (Gateway Bootstrap/Activation), §21-23 (Release Versioning/Channels/Staged Rollout), §25-29 (Remote Update System, Update Windows, Preconditions, Rollback, Failed Update Recovery), §30 (Signed Release Artifacts)
- ADR-0006 (POS/KDS Runtime), ADR-0009 (Outbox/Inbox — signing pattern precedent), ADR-0014 (Deployment — no Kubernetes on-premise), ADR-0015 (Observability — health endpoints), ADR-0019 (Device Identity — key rotation pattern), ADR-0020 (Offline Architecture)
- `.github/workflows/release.yml` (existing cosign/SBOM pipeline)
- `docs/runbooks/staged-rollout-canary.md`, `docs/runbooks/incident-bad-release-rollback.md`
