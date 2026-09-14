# I2 audit: would `ci.yml` run? — findings

**Date:** 2026-09-08. **Result: no defects found. Nothing was changed.**

## Why this was audited

`.github/workflows/ci.yml` is 32KB, 13 jobs, 35 `run:` steps, 51 `uses:`. This
repository has **no git remote**, so not one line of it has ever executed. The
working assumption was that a never-run workflow is a pile of untested
assumptions. That assumption was wrong, and this file records why, so nobody
spends the effort again.

## What was checked, and how

Static checks only — no remote, no `gh`, no push. A script extracted every
`--filter` target, every referenced script, every `uses:` and its ref, the
`needs:` graph, and the Postgres service block, then checked each against the
repository as it is today.

| Check                                               | Result                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `--filter` targets resolve to real workspace names  | all resolve                                                                             |
| referenced npm scripts exist in the named package   | all exist                                                                               |
| `actions/*` pinned to a retired major (`@v1`–`@v3`) | none — all `@v4`                                                                        |
| `needs:` naming a job that does not exist           | none                                                                                    |
| `ci-gate` gates every job                           | 11 of 12; `security-advisory` excluded **with a written reason** (OSV is informational) |
| Postgres service image                              | `postgres:16-alpine`, pinned                                                            |
| `DATABASE_URL` reaches the tier                     | set at job `env:` level, reused                                                         |
| CI invokes `test:postgres`, not only `test:e2e`     | it invokes both                                                                         |

## The one hazard worth naming, already handled

A real-Postgres tier that skips when `DATABASE_URL` is absent reports success
exactly like a tier that passed. In CI that variable is supposed to be present,
so a skip there is a failure wearing a green check.

`test/postgres/tier-liveness.postgres.spec.ts` exists for this and runs first
alphabetically by design, and the workflow comments say so at the step. The
hazard was found and closed before this audit looked for it.

## Two "findings" that were the instrument, not the file

Recorded because both are the shape that gets reported as a defect by someone
who does not check:

- **`--filter @pos/cloud-api` appears to match nothing.** It does — but only
  inside three COMMENTS, which document that the wrong name was already found
  and fixed, and that `pnpm` exits 0 when a filter matches nothing. The extractor
  did not separate code from prose.
- **`ci-gate` appears to gate zero jobs.** Its `needs:` is a multi-line YAML
  list; the parser only handled inline arrays. An empty result from a parser is
  a claim about the parser until an independent look says otherwise.

Every `MISS` for a "missing root script" was likewise a pnpm builtin
(`pnpm audit`, `pnpm config`, `pnpm cache`) or a word from prose.

## What remains, and it is not code

`ci.yml` cannot be validated further from here. Runner images, action
resolution, network egress, service-container startup and secrets are only
knowable on GitHub. **The blocker for I2 is entirely the missing remote**, and
creating one is the user's decision: publishing history to an external service
is not reversible.
