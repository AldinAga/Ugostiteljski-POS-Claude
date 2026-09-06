# Github Settings — Branch Protection & Repository Configuration

This document describes the required GitHub repository settings for the
Ugostiteljski POS monorepo. These settings are currently applied manually
(Settings -> Rules -> Rulesets) until we adopt a config-as-code tool
(e.g. Terraform `github` provider / Pulumi / `probots/settings`).

> Configure these on the `ugostiteljski-pos/ugostiteljski-pos` repository.
> Apply the same set to `develop` (the integration branch) but allow
> admins to bypass for hotfixes.

**STATUS: none of this is active yet.** This repository has no configured
git remote (`git remote -v` is empty) and only one branch, `master`. Nothing
in `.github/workflows/` has ever executed, so every guarantee this document
and `ci.yml` describe — the migration validation job, the integration tier
against real Postgres and Redis, the Playwright browser suite, the secret
scan — is written but unproven. Treat "CI will catch it" as false until a
remote exists and the first pipeline has actually run green.

This matters most for SQL migrations. `CLAUDE.md` states they are never
verified locally because they first run in CI; with no CI, they are
currently verified nowhere.

---

## 1. Require CI before merge (`master`, `develop`)

Source for the rule: the `ci-gate` job in `.github/workflows/ci.yml` is a
single required-status aggregation gate that passes only when every CI job
passes. This keeps branch protection simple (one required check) and robust
against new CI jobs being added without updating rule sets.

### Required status checks

Enable **"Require status checks to pass before merging"** and require this
status check:

| Required check | Source job in `<output placeholder>`1 | Notes                                                                                                |
| -------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `ci-gate`      | `ci-gate`                             | Aggregates: setup, format, lint, typecheck, unit, contract, migrations, build, integration, security |

- Set **"Require branches to be up to date before merging"** = ON.
  Ensures the PR is rebased on the target branch before merge so CI ran
  against the exact code that will land.
- Set **"Require conversation resolution before merging"** = ON.
- Do **NOT** enable "Require approvals" at the rule-set level — approval
  is enforced by CODEOWNERS (see section 3) so that only critical paths
  require review.

### Wait, where is each job reflected?

The `ci-gate` job (defined in `.github/workflows/ci.yml`) requires these
upstream jobs to report `success`:

1. setup
2. format (Prettier)
3. lint (ESLint)
4. typecheck (TypeScript)
5. unit (Vitest + Jest via turbo)
6. contract (schema / contract tests)
7. migrations (apply migrations on a fresh Postgres instance)
8. build (turbo build)
9. integration (e2e tests against Postgres + Redis)
10. security (pnpm audit, OSV-Scanner, gitleaks secret scan)

If any of those fails, `ci-gate` exits non-zero and the required check
remains red.

---

## 2. Deployment branch rules

- Restrict pushes to `master` to admins only.
- `develop` accepts pushes from anyone with write access, but still requires
  `ci-gate` to pass for PR merges.
- Release tags (`v*`) may be pushed only by admins. Tag protection:

  - Pattern: `v*`
  - Allowed actors: `admin` role only.

---

## 3. CODEOWNERS review

Enable the repository setting **"Require review from Code Owners"**. With it
on, GitHub automatically requests review from the owners listed in
`.github/CODEOWNERS` whenever a PR touches their paths.

Critical paths that **require** a CODEOWNER approval (cannot be overridden by
a single non-owner approval):

| Path pattern                          | Required reviewer team             | Why                           |
| ------------------------------------- | ---------------------------------- | ----------------------------- |
| `apps/cloud-api/src/**/payments*`     | `@ugostiteljski-pos/payments`      | Money movement                |
| `apps/cloud-api/src/**/fiscal*`       | `@ugostiteljski-pos/fiscalization` | Serbian fiscal law compliance |
| `apps/cloud-api/src/**/invoice*`      | `@ugostiteljski-pos/fiscalization` | Fiscal documents              |
| `apps/cloud-api/src/**/subscription*` | `@ugostiteljski-pos/subscriptions` | Billing / licenses            |
| `apps/cloud-api/src/**/entitlement*`  | `@ugostiteljski-pos/subscriptions` | Feature gating                |
| `apps/cloud-api/src/**/auth*`         | `@ugostiteljski-pos/security`      | Identity                      |
| `apps/cloud-api/src/**/guard*`        | `@ugostiteljski-pos/security`      | Authz                         |
| `**/.env.example`                     | `@ugostiteljski-pos/security`      | Secret hygiene                |
| `apps/cloud-api/**/migrations/`       | `@ugostiteljski-pos/database`      | Can break deployed sites      |
| `apps/site-gateway/**/migrations/`    | `@ugostiteljski-pos/database`      | Site-local DB                 |
| `apps/site-gateway/src/**/update*`    | `@ugostiteljski-pos/update-system` | OTA risk                      |
| `.github/`                            | `@ugostiteljski-pos/devops`        | CI / workflows                |

Set the number of required codeowner approvals to **1** for each critical
path. (You can enforce this via separate rulesets keyed on monorepo path
globs.)

---

## 4. Suggested merge strategy

- **Squash and merge** for PRs into `master` and `develop`.
  - Keeps commit history linear.
  - Conventional-commits style PR titles produce a clean changelog.
- Disable "Create a merge commit" for `master` / `develop` to avoid merge
  bubbles polluting history.
- Disable "Rebase and merge" (squash achieves the same end state with a
  cleaner subject).

---

## 5. Force pushes & branch deletion

- **Forbid force pushes** to `master`, `develop`, and any `release/*` branch.
- **Forbid branch deletion** of `master`, `develop`, `release/*`.
- Allow force-push on topic branches only (`feat/*`, `fix/*`, `chore/*`,
  `docs/*`). This is the default and needs no rule.

---

## 6. Linear history (optional but recommended)

- Settings -> General -> Pull Requests -> **"Ensure linear history for
  feature branches"** = ON. Combined with squash-merge, this guarantees a
  fully linear history from `develop` down through every feature branch.

---

## 7. Secret scanning & push protection

- Settings -> Code security -> **"Enable secret scanning"** = ON.
- **"Push protection"** = ON. Blocks pushes that contain detected secrets
  before they land in the repo.
- **"Secret scanning alerts"** notify `@ugostiteljski-pos/security`.
- Enable for **all** branches and for all GitHub-defined secret providers
  (database URLs, tokens, keys).

### Additional security features

- **Dependabot alerts**: ON (Settings -> General -> Data services).
- **Dependabot security updates**: ON.
- **Dependabot version updates**: ON — configured in
  `.github/dependabot.yml`.
- **CodeQL analysis**: recommended; add a separate workflow if we adopt it.
- **`pnpm audit` + OSV-Scanner + gitleaks** run in CI (`security` job) as
  defense in depth.

---

## 8. Default branch

- `master` is the default branch.
- `develop` is the long-lived integration branch. PRs target `develop`; PRs
  from `develop` to `master` are the release channel and follow the same
  branch-protection rules.

---

## 9. Team permissions

| Team                               | Role on repo                           |
| ---------------------------------- | -------------------------------------- |
| `@ugostiteljski-pos/maintainers`   | Admin                                  |
| `@ugostiteljski-pos/backend`       | Write                                  |
| `@ugostiteljski-pos/frontend`      | Write                                  |
| `@ugostiteljski-pos/mobile`        | Write                                  |
| `@ugostiteljski-pos/devops`        | Write                                  |
| `@ugostiteljski-pos/security`      | Write                                  |
| `@ugostiteljski-pos/payments`      | Triage (review-only on critical paths) |
| `@ugostiteljski-pos/fiscalization` | Triage                                 |
| `@ugostiteljski-pos/subscriptions` | Triage                                 |
| `@ugostiteljski-pos/database`      | Triage                                 |
| `@ugostiteljski-pos/update-system` | Triage                                 |

Critical-path teams get **Triage** (not Write) so they can review but not
merge their own changes; the merge is gated by the `ci-gate` check and by
CODEOWNERS review on the PR.

---

## 10. Required statuses — quick reference

When you go to Settings -> Rulesets -> New ruleset (target: `master`),
configure:

- **Require a pull request before merging**: 0 approvals (CODEOWNERS handles
  approval) + "Require review from Code Owners" ON + "Allow stale request
  reviews" OFF + "Require conversation resolution" ON.
- **Require status checks to pass**: require `ci-gate`, set "Require
  branches to be up to date" ON.
- **Block force pushes**: ON.
- **Restrict deletions**: ON.
- **Require linear history**: ON.

Apply the same ruleset to `develop` but with **"Bypass list"** = the
`maintainers` / `devops` team so they can hotfix the integration branch
without waiting for the full pipeline.

---

## 11. Webhooks & integrations (optional)

- If we adopt Slack, configure the GitHub Slack app to notify on `ci-gate`
  failures and on PRs touching CODEOWNERS-critical paths.
- If we adopt Linear / Jira, link the PR template's "Closes #" field.

---

## 12. Setting all of this with the GitHub CLI

For repeatable setup, the following `gh` commands create a ruleset
equivocation of the above (run by an admin):

```bash
# Create a ruleset that requires ci-gate on master
gh api repos/ugostiteljski-pos/ugostiteljski-pos/rulesets \
  -X POST \
  -f name="Require CI on master" \
  -f target="branch" \
  -f enforcement="active" \
  -F conditions[ref_name][include][]="refs/heads/master" \
  -F conditions[ref_name][include][]="refs/heads/develop" \
  -f rule_type="required_status_checks" \
  -F required_status_checks[][context]="ci-gate" \
  -F required_status_checks[][strict]=true

# Lock down force pushes
gh api repos/ugostiteljski-pos/ugostiteljski-pos/rulesets \
  -X POST \
  -f name="No force-push / no delete on master/develop" \
  -f target="branch" \
  -f enforcement="active" \
  -F conditions[ref_name][include][]="refs/heads/master" \
  -F conditions[ref_name][include][]="refs/heads/develop" \
  -f rule_type="non_fast_forward" \
  -f rule_type="deletion"

# Enable branch protection on the default branch
gh api repos/ugostiteljski-pos/ugostiteljski-pos/branches/master/protection \
  -X PUT \
  -f required_status_checks[strict]=true \
  -f required_status_checks[contexts][]="ci-gate" \
  -f enforce_admins=true \
  -f required_pull_request_reviews[require_code_owner_reviews]=true \
  -f restrictions=

# Enable secret scanning + push protection
gh api repos/ugostiteljski-pos/ugostiteljski-pos \
  -X PATCH \
  -F security_and_analysis[secret_scanning][status]=enabled \
  -F security_and_analysis[secret_scanning_push_protection][status]=enabled
```

> Command flags and field names evolve over time; verify against
> https://cli.github.com/manual/gh_api and
> https://docs.github.com/en/rest/repos/rules before running.
