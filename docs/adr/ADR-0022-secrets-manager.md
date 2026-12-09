# ADR-0022: Runtime Secrets Manager

## Status

Accepted (2026-09-21) — implemented: `SecretsProvider` abstraction (env/SSM) built and wired into all three services' bootstraps (`cloud-api`, `site-gateway`, `cloud-worker`), and `site-gateway`/`cloud-worker`'s pino loggers carry an explicit `redact` list covering every key each service resolves through the provider (`core/logger.ts`, `config/logger.ts`). `cloud-api` uses Nest's default logger, which is not given structured objects to log at startup, so no equivalent redact list was needed there. `@pos/logging` (the shared logging package) is still an empty Phase-0 placeholder — each service configures its own pino instance directly.

## Date

2026-09-21

## Owners

- Technical Lead
- Backend Team
- DevOps/Infrastructure

## Context

Phase 8 §7 ("Secrets Management") requires that central signing keys, API credentials, fiscal provider credentials, DB credentials, and webhook secrets never live in source control, frontend bundles, or plain env files in production, with rotation, revocation, access logging, and separation of duties.

Today:

- `packages/config/src/env.ts` defines every service's configuration as typed Zod schemas (`DatabaseConfigSchema`, `AuthConfigSchema`, etc.) read directly from `process.env` — this validation layer is good and should not change.
- `infrastructure/iac/Terraform/modules/secrets/main.tf` already provisions **AWS SSM Parameter Store** (`SecureString` type, path `/{project}/{environment}/{KEY}`) — this is a real, committed decision already made at the infrastructure layer, even though ADR-0014 (cloud provider selection) formally still lists the provider as undecided. Building this ADR around SSM Parameter Store rather than debating providers from scratch reflects what the codebase has already committed to, not a new preference.
- Nothing in `apps/cloud-api`, `apps/cloud-worker`, or `apps/site-gateway` reads from SSM (or any secrets backend) at runtime — every service still reads `process.env` directly, meaning in any real deployment those SSM parameters would need to be materialized into env vars by the deployment tooling (task definition, systemd `EnvironmentFile`, etc.) before the process starts. That pattern works but provides none of Phase 8 §7's requirements: no rotation without a redeploy, no per-secret access logging, no runtime revocation.
- The codebase already has a proven pattern for "an external integration must be swappable and must never silently fail": `FiscalizationProvider`, `PaymentProvider`, `NotificationProvider`, `BillingProvider` (ADR references throughout Phase 1/5/6/7) — each is an interface with a real implementation and a Noop implementation chosen by config, never a bare vendor SDK call sprinkled through business code.

## Decision

### Accepted: AWS SSM Parameter Store as the concrete backend, behind a `SecretsProvider` interface

Do not commit every service to calling the AWS SDK directly. Add one new abstraction, following the exact shape of the existing provider pattern:

```text
packages/config/src/secrets/
  secrets-provider.interface.ts   — get(key): Promise<string | undefined>
                                     getMany(keys): Promise<Record<string,string|undefined>>
                                     (read-only at runtime — writing/rotating a
                                     secret is an infra/operator action via
                                     Terraform or the AWS console/CLI, NOT an
                                     application code path; this mirrors how
                                     entitlement signing keys are managed, not
                                     invented fresh here)
  ssm-secrets-provider.ts         — real implementation, AWS SDK v3
                                     @aws-sdk/client-ssm, GetParameter(s) with
                                     WithDecryption: true, path = the SAME
                                     /{project}/{environment}/{KEY} scheme the
                                     Terraform module already writes to — no
                                     new naming convention to invent.
  env-secrets-provider.ts         — reads process.env directly (today's
                                     behaviour), the ALWAYS-AVAILABLE fallback
                                     for local development and this
                                     environment's own "no live AWS access"
                                     constraint (see docs/runbooks/
                                     production-deployment.md's honesty
                                     convention).
  secrets-provider.factory.ts     — chooses SSM vs env by a single
                                     SECRETS_PROVIDER=ssm|env config value,
                                     defaulting to `env` so nothing breaks for
                                     existing local/CI setups.
```

Startup sequence (all three long-running services — `cloud-api`, `cloud-worker`, `site-gateway`):

```text
1. Resolve SecretsProvider from SECRETS_PROVIDER.
2. Fetch the small, fixed set of true secrets this service needs
   (DB credentials, JWT signing secret, fiscal/payment provider API keys,
   webhook secrets, entitlement signing private key reference) BEFORE
   constructing the Nest application context.
3. Merge fetched values into process.env (or a config object passed through
   Nest's ConfigModule) so the EXISTING Zod schemas in env.ts validate them
   exactly as today — the schemas are the single source of truth for shape,
   secrets storage is only about WHERE the values come from before that
   validation runs.
4. Fail fast (do not start the process) if a required secret is missing —
   this is the SAME "never fake success" rule already load-bearing elsewhere
   in this codebase (CLAUDE.md), just applied to secret resolution.
```

### Accepted: secret VALUE never appears in application logs

`packages/logging` (or wherever structured logging is centralized) gets a redaction rule for any config key resolved through `SecretsProvider` — this is enforcement, not just a convention, so a future accidental `logger.debug(config)` cannot leak a credential. Concretely: the fetched secret values are held in a `SecretString`-like wrapper whose default `toString()`/JSON serialization returns `"[REDACTED]"`, and only an explicit `.reveal()` call (used exactly once, at the point the raw value is handed to e.g. the Postgres client) returns the real value.

### Accepted: this does not change how the entitlement signing private key is protected

Phase 7's entitlement signing key already has its own stricter treatment (never distributed to restaurants, rotation procedure in ADR-0019/central-admin). This ADR's `SecretsProvider` is how the signing key's **storage location** is resolved (a reference, e.g. an SSM parameter name or ARN) — it does not change the signing/verification logic itself, and does not loosen anything about that key's existing protection.

### Deferred: a dedicated secrets vault product (HashiCorp Vault, Doppler, Infisical)

Not adopted now. See Alternatives.

## Alternatives Considered

### HashiCorp Vault

**Pros:** Industry-standard, dynamic secrets (short-lived DB credentials), fine-grained policy engine, audit logging built in.

**Cons:** Requires operating a Vault cluster (or paying for Vault Cloud) — new infrastructure to run and secure, disproportionate to a small-to-medium team per ADR-0001's stated team-size constraint, and duplicates capability AWS SSM Parameter Store already provides (encryption at rest via KMS, IAM-based access control, CloudTrail access logging) for a stack that's already committed to AWS at the infrastructure layer (see Context).

**Verdict:** Rejected for V1. Revisit if dynamic/short-lived credential issuance becomes a genuine requirement (see Migration/Reversal Plan) — the `SecretsProvider` interface this ADR introduces makes that a new implementation behind the same interface, not a rewrite.

### Doppler / Infisical (multi-cloud secrets platforms)

**Pros:** Provider-neutral (works before ADR-0014's cloud provider is formally locked), pleasant developer UX, built-in secret rotation workflows.

**Cons:** Adds a third-party SaaS dependency and its own outage risk to the critical path of every service's startup; the infrastructure layer has already committed to AWS SSM (Context) so the "provider-neutral" benefit is moot in practice — building against SSM directly avoids paying for and operating a redundant layer.

**Verdict:** Rejected. The `SecretsProvider` interface keeps this reversible if the AWS commitment is ever revisited.

### AWS Secrets Manager (instead of SSM Parameter Store)

**Pros:** Built-in automatic rotation for RDS/other AWS-native credentials, resource policies, native cross-account sharing.

**Cons:** Meaningfully more expensive per secret than SSM Parameter Store `SecureString` (Secrets Manager bills per secret per month; Parameter Store's standard tier is free, advanced tier is a fraction of Secrets Manager's cost) for a project of this size with a bounded, small number of true secrets — the Terraform module already committed to Parameter Store (Context), and nothing about this project's current requirements (no automatic RDS rotation need yet, since the DB credential itself is not auto-rotated today) justifies the extra cost.

**Verdict:** Rejected for V1. The `SecretsProvider` interface makes a future switch to Secrets Manager a new provider implementation, not an application-code rewrite — genuinely low-cost to defer.

### Keep reading `process.env` directly everywhere (status quo)

**Pros:** Zero new code.

**Cons:** Explicitly fails Phase 8 §7's requirements (no rotation without redeploy, no access logging, no runtime revocation) and was the Phase 8 audit's second-highest-priority open item.

**Verdict:** Rejected as a permanent state.

## Consequences

### Positive

- Reuses infrastructure that is already committed (Terraform SSM module) rather than introducing a second, competing secrets story.
- The provider-interface pattern is identical to four other integrations already in this codebase (`FiscalizationProvider`, `PaymentProvider`, `NotificationProvider`, `BillingProvider`) — no new architectural idiom for the team to learn.
- `env`-mode remains the default, so this machine's own documented "no live AWS access" constraint (CLAUDE.md, production-deployment.md) is not a blocker to writing and testing this code — the SSM-backed path is written and unit-tested against a mocked AWS SDK client, and its real behavior against a live AWS account is explicitly the first-real-deployment verification step, same honesty framing as `release.yml`'s own header comment.
- Redaction-by-default (`SecretString` wrapper) closes a real, easy-to-hit mistake class (accidental secret logging) rather than relying on developer discipline alone.

### Negative

- Every long-running service now has a startup-time network dependency on SSM (in `ssm` mode) — a transient AWS API outage during a cold start/restart could delay startup. Mitigated by a bounded retry-with-backoff and a clear fail-fast error (not a silent hang) if resolution never succeeds.
- SSM Parameter Store's `SecureString` GetParameter calls incur a small per-call cost at scale; mitigated by fetching once at startup and caching in-process for the process lifetime (not re-fetching per request) — secrets that must rotate without a restart are out of scope for V1 (see Migration/Reversal Plan).
- Does not provide automatic credential rotation (SSM Parameter Store alone doesn't rotate for you the way Secrets Manager can for RDS) — rotation remains an operator-driven Terraform/console action, same as key rotation already is for entitlement signing.

### Mitigations

| Concern                                    | Mitigation                                                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SSM outage delays service startup          | Bounded retry-with-backoff, fail-fast (not infinite hang) with a clear error surfaced to health checks/observability.                                                                      |
| Secret value accidentally logged           | `SecretString` wrapper redacts by default; explicit `.reveal()` required, code-reviewable at each call site.                                                                               |
| No live AWS access in this dev environment | `env`-mode default keeps local dev/CI unaffected; SSM path unit-tested against a mocked client, verified for real on first actual AWS deployment (same honesty convention as release.yml). |
| Cost at scale from per-call GetParameter   | Fetch-once-at-startup, in-process cache for process lifetime — no per-request SSM calls.                                                                                                   |

## Migration / Reversal Plan

### Adding a new SecretsProvider implementation (Vault, Secrets Manager, Doppler, etc.)

1. Implement the same `SecretsProvider` interface against the new backend.
2. Add it as a new `SECRETS_PROVIDER` option in the factory.
3. No changes needed to `env.ts`'s Zod schemas or any service's business logic — they only ever see already-resolved, already-validated config values.

**Trigger conditions:** A genuine need for dynamic/short-lived credentials (Vault), a cross-cloud requirement (Doppler/Infisical), or ADR-0014 formally locking a non-AWS provider.

### Adding rotation-without-restart for a specific secret

1. That secret's consumer subscribes to a refresh signal (e.g. a periodic re-fetch, or an SSM `Advanced` parameter policy notification via EventBridge) instead of relying on the once-at-startup cache.
2. Scope this per-secret, starting with the highest-value case (e.g. a payment provider API key), not as a blanket change to every secret.

**Trigger conditions:** A real incident or compliance requirement where redeploy-to-rotate is too slow.

## References

- Phase 8 §7 (Secrets Management), §84 (Data Privacy — related), §85 (Audit Retention — related for access logging)
- ADR-0001 (Modular Monolith — team-size constraint reasoning), ADR-0009/ADR-0019 (existing Ed25519 signing-key pattern this ADR deliberately does not duplicate or replace)
- `infrastructure/iac/Terraform/modules/secrets/` (existing SSM Parameter Store provisioning)
- `packages/config/src/env.ts` (existing Zod validation layer, unchanged by this ADR)
- `docs/runbooks/production-deployment.md` (this repo's honesty convention re: untested-in-this-environment infrastructure)
