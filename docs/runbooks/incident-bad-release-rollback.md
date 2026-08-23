# Incident: Bad cloud-api Release — Detection and Rollback

**Status:** Draft, written against the real code/config in this session and
not yet rehearsed as a live drill (no staging/production deployment
pipeline exists in this environment — see
`docs/runbooks/production-deployment.md` for the project's honesty-first
convention).

**Scope:** a newly-deployed `cloud-api` version has a real bug (elevated
error rate, broken endpoint, bad data write, crash loop) discovered after
it started receiving traffic. This document covers detecting it fast and
rolling back with the mechanism that **actually exists today** — a full
redeploy of the previous image tag, with no traffic-splitting in between.

**Update:** a staged-rollout/canary procedure now exists —
`docs/runbooks/staged-rollout-canary.md` (canary-tenant routing for
cloud-api/cloud-worker, canary-location deploy order for site-gateway). It
has been written and structurally reviewed but **not yet exercised against
live infrastructure** (see that document's own status line), and it
depends on infrastructure (a second cloud-api pool + Caddyfile routing
block) that has not been provisioned anywhere yet. Until a canary is
actually running, or if the canary infrastructure itself is what's
suspect, the full-redeploy procedure below remains the real, load-bearing
rollback path — treat it as the fallback, not as superseded.

---

## 1. Detecting a bad release fast

### 1.1 Build identity — know what's actually running

`GET /api/v1/health/build-info`
(`apps/cloud-api/src/modules/health/health.controller.ts`) returns
`{ version, commit, timestamp, appEnv }` sourced from `ConfigService`
(`build.version`/`build.commit`/`build.timestamp`, populated at build/deploy
time). Check this **immediately** after any deploy and again the moment an
incident is suspected — the single most common self-inflicted delay in a
bad-release incident is not knowing for certain which commit is actually
serving traffic (a rollback that "didn't seem to help" is often a rollback
that didn't actually roll back, because a stale replica was still in the
pool). Confirm every replica agrees, not just one.

### 1.2 Metrics — the real, live signals

`GET /api/v1/metrics` (`apps/cloud-api/src/modules/metrics/`, `prom-client`
text-exposition, see `docs/runbooks/production-deployment.md` §1.2) is real
and already emits, per-request:

- `http_request_duration_seconds` — histogram, labeled `method`/`route`/
  `status_code`. A bad release usually shows up here first: a spike in the
  `5xx`-labeled series for one specific route (the one the bug touches),
  or a latency regression across the board (e.g. an accidentally
  un-indexed query added in the release).
- `auth_failures_total` — labeled `guard`/`reason`. Useful if the bad
  release broke JWT verification, RBAC, or the entitlement guard
  specifically — a spike here that correlates with the deploy timestamp
  (not with actual attack traffic) is a strong signal the release itself
  broke auth.
- `idempotency_key_replay_total` — a spike can indicate clients are
  retrying failed requests more than usual, a secondary symptom of a
  release that's causing errors/timeouts.
- Node process metrics (event loop lag, heap/RSS, GC pause) — catches a
  release with a memory leak or a synchronous-blocking bug before it fully
  crashes the process.

### 1.3 Alerting

`infrastructure/monitoring/prometheus/alerts.yml` already has rules that
are relevant to this scenario: `HighErrorRate` (5xx ratio > 5% for 5m, over
the real `http_requests_total`-shaped data — **note:** the alert file
literally references `http_requests_total`, cloud-api's real metric is
`http_request_duration_seconds` with a `_count`/`_bucket` suffix per
Prometheus histogram convention; reconcile the exact metric name before
relying on this rule firing — see the caveat in
`docs/runbooks/incident-cloud-api-outage.md` §1.2 for the fuller list of
alert rules that assume exporters/label conventions not yet wired up in
this repo) and `HighRequestLatency` (p95 > 1s for 5m). Both are the right
_shape_ of alert for a bad release — an error-rate or latency regression
correlated with a deploy — but confirm the exact metric names match reality
before trusting them to page anyone; do not assume `alerts.yml` is fully
production-validated just because the file exists.

### 1.4 The fastest real signal: correlate with the deploy timestamp

Because there is no canary/staged rollout (see §2), the practical detection
method today is: **watch `/api/v1/metrics` and application logs for the
first several minutes immediately after every deploy**, specifically
looking for a step-change at the deploy timestamp (visible via `build-info`
per §1.1) rather than waiting for a 5-minute-average alert threshold to
trip. A human watching a dashboard for the first 5-10 minutes after each
release catches most bad releases faster than the current alerting
`for: 5m` windows would.

---

## 2. Rollback — the mechanism that actually exists today

**Be honest about this, do not overstate it:** this repo has no staged
rollout, canary deployment, or blue-green mechanism. Rollback means
**redeploying the previous image tag**, full stop. There is no
percentage-based traffic shift, no automatic rollback-on-error-rate, and
no built-in "hold at 10% traffic and watch" step.

### 2.1 Procedure

1. Identify the last known-good image tag/commit — cross-reference
   `GET /api/v1/health/build-info` output from before the bad deploy (if
   captured/logged — this is exactly why §1.1 matters) or the CI/registry
   history for the previous successfully-deployed tag.
2. Rebuild or re-pull that exact previous image
   (`infrastructure/docker/Dockerfile.cloud-api`, built from the repo root
   per that file's own header comment — building with `apps/cloud-api` as
   the context will fail because workspace packages
   `@pos/entitlement-contracts`/`@pos/module-registry` won't resolve).
3. Redeploy via whatever container runtime/orchestrator is chosen
   (`docker-compose.yml` for the local/dev topology this repo ships;
   production's specific orchestrator is intentionally provider-neutral
   per `deployment-topology.md` §2.1 and locked by a future ADR, not by
   this runbook) — this is a full replace-the-running-image operation, not
   a gradual shift.
4. Confirm the rollback actually took via `GET /api/v1/health/build-info`
   on every replica (see §1.1 — the same discipline that helps detect the
   bad release also confirms the rollback worked) and watch
   `GET /api/v1/metrics` for the error rate/latency to return to baseline.
5. Roll back `cloud-worker` too if the bad release touched anything it
   shares code with (most business logic) — cloud-api and cloud-worker are
   built from the same monorepo and commonly deployed together; rolling
   back only one while the other stays on the bad commit risks a
   version-skew bug that's worse than either version alone.

### 2.2 The migration-compatibility concern — do not duplicate, reference

If the bad release included a database migration, rollback is **not** as
simple as redeploying the old image — the old code may not be compatible
with the new schema. This exact concern (expand/contract discipline for
migrations during a rolling deploy) is already covered in full in
`docs/runbooks/production-deployment.md` §5 ("Migration on deploy") —
read that section before rolling back a release that shipped a migration,
rather than duplicating that guidance here. The short version repeated
only as a pointer, not a replacement: migrations should already have been
additive/backward-compatible per that section's discipline, which is what
makes rolling the _application_ code back to the previous version safe
even though the _schema_ stays at the new version — reversing the schema
itself (running a down-migration) is a separate, much riskier decision not
covered by a simple image-tag rollback, and should not be attempted as a
first response.

### 2.3 What rollback does NOT undo

- **Data already written by the bad release** (e.g. a bug that wrote
  incorrect `orders`/`payments` rows before being caught) — rolling back
  the code does not retroactively fix already-persisted bad data. That's a
  separate data-remediation task, scoped per-incident, potentially
  requiring the backup/restore drill machinery
  (`docs/runbooks/backup-restore-drill.md`) if the damage is severe enough
  to need a point-in-time comparison — but restoring the whole database
  from backup is a last resort, not a routine response to a bad release.
- **Site Gateway outbox events already synced under the bad release's
  logic** — if the bad release changed how `SyncService.ingestEvent()`
  applies an offline event type (see
  `docs/superpowers/specs/2026-08-18-offline-order-creation.md` §6) and
  mis-applied some, those already-applied effects need the same manual
  data-remediation treatment as above, not an automatic replay.

---

## 3. Post-incident

- Record the bad commit/tag, the detection method that actually caught it
  (which metric/alert/manual observation), and the time-to-detect and
  time-to-rollback — this is the raw material for eventually tightening
  the `for: 5m` alert windows in §1.3 or building the canary/staged-rollout
  mechanism this repo currently lacks, if bad releases turn out to be a
  recurring problem worth that investment.
- If the root cause was a metric-name mismatch in `alerts.yml` (see §1.3)
  rather than a true detection gap, fix the alert rule as part of the
  incident follow-up, not as a separate deferred task — a rollback runbook
  that relies on an alert rule that doesn't actually match cloud-api's real
  metric names is a real gap, not a hypothetical one.

---

## 4. References

- `apps/cloud-api/src/modules/health/health.controller.ts` —
  `/build-info`.
- `apps/cloud-api/src/modules/metrics/` — `/api/v1/metrics`.
- `infrastructure/monitoring/prometheus/alerts.yml` — alerting rules,
  including the metric-name caveat in §1.3 above.
- `infrastructure/docker/Dockerfile.cloud-api` — build mechanism (repo-root
  build context requirement).
- `infrastructure/docker/docker-compose.yml` — the deployment mechanism
  this runbook's rollback procedure targets.
- `docs/runbooks/production-deployment.md` §5 — migration expand/contract
  discipline, referenced not duplicated in §2.2 above.
- `docs/runbooks/backup-restore-drill.md` — last-resort data remediation
  path if a bad release corrupted persisted data.
- `docs/superpowers/specs/2026-08-18-offline-order-creation.md` §6 — sync
  event application logic, relevant if the bad release touched
  `SyncService`.
- `docs/runbooks/incident-cloud-api-outage.md` — if the release caused a
  full outage rather than a contained bug, that document's detection
  section covers the same metrics/alerts in more detail.
- `docs/runbooks/staged-rollout-canary.md` — the canary-tenant/canary-
  location procedure that, once its infrastructure prerequisites exist,
  should catch most bad releases before they reach every tenant/location in
  the first place, making a full rollback like this one rarer.
- `.github/workflows/release.yml` — how a release image is built, signed
  (cosign keyless), and SBOM'd before either this rollback procedure or the
  canary rollout ever sees it.
