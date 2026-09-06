<!--
Pull request template for the Ugostiteljski POS monorepo.
Fill in every section. Mark checkboxes ([x]) where applicable.
Sections marked CRITICAL (payments / fiscalization / subscription /
security / migrations / update-system) require explicit CODEOWNERS
review - see .github/CODEOWNERS.
-->

## Description

<!-- What does this PR do and why? Link the issue/task: "Closes #123". -->
<!-- If this is a revert or follow-up, link the original PR. -->

Closes #

### Summary of changes

<!-- 1-3 bullet points describing the actual changes. -->

-

### Context / motivation

<!-- Why is this change needed? What problem does it solve? -->

## Type of change

<!-- Check all that apply. -->

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] Feature (non-breaking change that adds functionality)
- [ ] Refactor (no functional change)
- [ ] Performance improvement
- [ ] Docs / build / CI only
- [ ] Test only
- [ ] Chore (dependency bump, config, tooling)

### Critical-path change?

<!-- Check any that apply. These trigger mandatory CODEOWNERS review. -->

- [ ] Payments (`@ugostiteljski-pos/payments`)
- [ ] Fiscalization (`@ugostiteljski-pos/fiscalization`)
- [ ] Subscription / entitlement / license (`@ugostiteljski-pos/subscriptions`)
- [ ] Security / auth / secrets / PII (`@ugostiteljski-pos/security`)
- [ ] Database migration (`@ugostiteljski-pos/database`)
- [ ] Site update / OTA rollout (`@ugostiteljski-pos/update-system`)

If you checked any of the above, the corresponding team(s) are required
reviewers and the PR must not be merged until they approve.

## Testing notes

### How this was tested

<!-- Describe what you ran. Be specific: test names, commands, manual steps. -->

- [ ] Unit tests pass locally (`pnpm test`)
- [ ] Lint / format / typecheck pass (`pnpm lint`, `pnpm format:check`, `pnpm typecheck`)
- [ ] Build passes (`pnpm build`)
- [ ] Integration / e2e tests pass (`pnpm test:e2e`)
- [ ] Manual smoke test (describe below)

### Manual test plan

<!-- If manual testing was done, list the steps a reviewer can reproduce. -->

1.
2.
3.

### Coverage

<!-- If you added/changed code, note coverage. New code should not drop
     overall coverage below the project threshold. -->

- Affected files:
- New/changed lines covered: (yes / no / N/A)

## Breaking changes

- [ ] No breaking changes
- [ ] Breaking change (describe below)

<!-- If breaking, describe: what breaks, for whom (API consumers, deployed
     sites, mobile app), and the migration path. Link an ADR if you wrote one
     in docs/adr. -->

### Breaking change details

- **What breaks**:
- **Who is affected**:
- **Migration path**:
- **ADR / doc**: docs/adr/

## Database migrations

<!-- Only fill if this PR adds or modifies migrations. -->

- [ ] No migration changes
- [ ] New migration(s) added (forward-only)
- [ ] Existing migration(s) modified (requires approval from `@ugostiteljski-pos/database`)

### Migration details

- Migration filename(s):
- Tested on fresh DB (`pnpm --filter @pos/cloud-api db:migrate`): (yes / no)
- Tested down/rollback if applicable: (yes / no / N/A)
- Data backfill required: (yes / no / N/A)

## Checklist

- [ ] My code follows the project style (Prettier + ESLint pass)
- [ ] I added tests for new functionality
- [ ] I updated documentation (README, ADR, runbook) where relevant
- [ ] I added a changeset (`pnpm changeset`) if this should be released
- [ ] No secrets / credentials committed
- [ ] I am submitting this from a branch (not `master`)
- [ ] The PR title is clear and conventional-commits style (`feat:`, `fix:`, `chore:`, ...)
