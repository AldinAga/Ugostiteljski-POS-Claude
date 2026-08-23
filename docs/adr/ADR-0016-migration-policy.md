# ADR-0016: Database Migration Policy

## Status

Accepted

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team

## Context

Two databases exist in this system: Cloud PostgreSQL (ADR-0003) and per-site Gateway SQLite (ADR-0004). Both need a disciplined, versioned migration process — an uncontrolled schema change against a production database with live tenant data is one of the highest-risk operations available to the team.

Phase 0 §18 ("Database migration politika") sets the policy:

```text
Sve migrations su versioned u Git-u.
Nikada ručne production schema izmene.

Za rolling/backward-compatible promene:
EXPAND
MIGRATE
CONTRACT

Critical migration zahteva:
- backup
- test restore
- compatibility proveru
- rollback ili forward-fix plan

Ne pretpostavljati da je down() migration bezbedan posle novih production podataka.
```

The actual tool in use is confirmed by `apps/cloud-api/package.json`'s scripts:

```json
"db:generate": "drizzle-kit generate",
"db:migrate": "drizzle-kit migrate",
"db:push": "drizzle-kit push",
"db:studio": "drizzle-kit studio",
"db:seed": "ts-node -r tsconfig-paths/register src/database/seed.ts"
```

— i.e. **drizzle-kit**, consistent with `drizzle-orm` as the query layer already selected for Cloud API (per Phase 0 §17 ORM spike and `apps/cloud-api`'s dependencies).

## Decision

### All migrations are versioned, generated files committed to Git

Every schema change is expressed as a drizzle-kit-generated migration file, committed to version control alongside the code that depends on it. `db:generate` produces the migration from the current Drizzle schema definition (`apps/cloud-api/src/database/schema/index.ts`); `db:migrate` applies pending migrations against a target database. **`db:push`** (which syncs the schema directly without generating a migration file) is a development-only convenience — it is never used against a production or shared database, since it bypasses the versioned-migration-file requirement.

### No manual production schema changes

Production schema changes happen exclusively through `db:migrate` running committed migration files. Ad hoc `ALTER TABLE` or manual DDL against production is not permitted, mirroring Phase 0 §18's explicit prohibition.

### EXPAND → MIGRATE → CONTRACT for backward-incompatible changes

For any change that would otherwise break currently-deployed application code mid-rollout (renaming a column, changing a type, splitting a table), the three-phase pattern applies:

1. **EXPAND**: Add the new column/table/structure alongside the old one; deploy application code that can read/write both old and new shapes.
2. **MIGRATE**: Backfill data into the new structure; deploy application code that prefers the new shape but still tolerates the old one during rollout.
3. **CONTRACT**: Once all instances are confirmed running code that no longer needs the old structure, drop it in a subsequent migration.

This avoids a hard cutover that would break in-flight requests or older, not-yet-redeployed instances during a rolling deployment.

### Critical migrations require a documented safety checklist

A migration is "critical" if it touches financially significant tables (orders, payments, fiscal documents), affects a large row count, or is not easily reversible. Critical migrations require, before running against production:

- a fresh backup immediately prior;
- a test restore of that backup verified to work;
- an explicit compatibility check against currently-deployed application code (does old code still function against the new schema during rollout, per EXPAND/MIGRATE/CONTRACT);
- a documented rollback plan **or** forward-fix plan — and this ADR explicitly does not assume a generated `down()` migration is safe to run once new production data exists (a `down()` that drops a column, for instance, would destroy any data written to that column after the `up()` ran).

### Gateway (SQLite) migrations

The same versioned-migration-in-Git discipline applies to the Site Gateway's local SQLite schema (ADR-0004), adapted for the fact that Gateway migrations run unattended on restaurant-premise hardware on Gateway startup/update rather than via an operator-triggered `db:migrate` — the safety bar (test restore capability, no destructive `down()` assumptions) is the same, but automated rather than manually gated.

## Alternatives Considered

### Manual/ad hoc schema changes for speed

**Pros:** Faster for a one-off urgent fix.

**Cons:** Explicitly prohibited by Phase 0 §18; untracked schema drift between environments; no audit trail of what changed and why.

**Verdict:** Rejected outright.

### A different ORM/migration tool (Prisma, TypeORM, Knex)

**Pros:** Prisma in particular has a well-known migration workflow; some team familiarity may exist.

**Cons:** `drizzle-orm`/`drizzle-kit` is already the selected ORM (Phase 0 §17 ORM spike), confirmed in active use in `apps/cloud-api`; switching tools mid-project would be pure churn with no functional benefit for this decision's scope.

**Verdict:** Rejected — not a live alternative given the ORM is already settled elsewhere; this ADR documents the migration policy on top of that existing choice.

### Always using `down()` migrations for rollback

**Pros:** Simple mental model — "just run the reverse."

**Cons:** Phase 0 §18 explicitly warns against assuming `down()` is safe once new production data exists; a naive reverse migration can silently destroy data written after the forward migration ran.

**Verdict:** Rejected as a blanket policy. Rollback strategy is evaluated per-migration as part of the critical-migration checklist; a forward-fix is often safer than a mechanical `down()`.

## Consequences

### Positive

- Full audit trail of every schema change, tied to the Git history and code that depends on it.
- EXPAND/MIGRATE/CONTRACT avoids breaking in-flight rolling deployments.
- Backup/test-restore requirement for critical migrations catches unrecoverable mistakes before they happen against production.
- Consistent tooling (drizzle-kit) across schema authoring and migration execution.

### Negative

- EXPAND/MIGRATE/CONTRACT is more work than a single direct schema change — three deployments instead of one for backward-incompatible changes.
- Critical-migration checklist adds process overhead that could be skipped under time pressure without discipline.
- Gateway migrations run unattended across many restaurant-premise devices, which is a larger blast radius for a bad migration than a single production database.

### Mitigations

| Concern                          | Mitigation                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| EXPAND/MIGRATE/CONTRACT overhead | Only required for genuinely backward-incompatible changes; additive changes (new nullable column, new table) can go through in one step                    |
| Checklist skipped under pressure | Critical migrations gated in code review / deployment checklist, not left to individual discretion                                                         |
| Gateway migration blast radius   | Gateway migrations tested in the local developer bootstrap (Phase 0 §71) and deterministic seed data (Phase 0 §72) environments before any release rollout |

## Migration / Reversal Plan

### Switching migration tooling

If drizzle-kit proves inadequate (unlikely given it's already the settled ORM choice):

1. Export current schema state as the baseline for the new tool.
2. Re-point `db:generate`/`db:migrate` scripts at the new tool.
3. Re-run the full migration history conceptually (not literally) by establishing the new tool's baseline against the existing production schema.

**Trigger conditions:** A fundamental drizzle-kit limitation blocking a required schema change, not currently anticipated.

### Rolling back a bad migration

Per this ADR's policy, a bad migration is addressed via a **forward-fix migration** by default (a new migration that corrects the issue), not a `down()` migration, unless the critical-migration checklist's compatibility check confirms a `down()` is safe for the specific data involved.

## References

- Phase 0 §17 (ORM / query layer spike), §18 (Database migration politika), §71 (Local developer bootstrap), §72 (Deterministic seed data)
- `apps/cloud-api/package.json` (`db:generate`, `db:migrate`, `db:push`, `db:studio`, `db:seed` scripts)
- ADR-0003 (Cloud Database), ADR-0004 (Gateway Database)
