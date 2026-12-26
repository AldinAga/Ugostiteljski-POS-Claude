# Migration of apps/site-gateway to @platform/licensing 0.7.1

Date: 2026-12-22. Branch: `feat/licensing-kit-0-7-1` (from master d3b2b8a0). Status: the vendoring itself landed in master through the lockfile owner's PR #328; this document keeps the analysis and the test proof.

## Proof that the gateway runs on 0.7.1

Before #328, the tarball was vendored on this branch (commit e3ed9fbc, later reverted here so the lockfile change stays with its owner) and the gateway was run against it through a private overlay of `node_modules` (the shared install was not touched):

- The tarball's sha512 (`sha512-mjYUE56RsZeO4OkFYY0YhluQ0p5pgE3RRHXiF6lZ3cw6JJEyyFgCHITyYHhGaTWb4BAR/+bw76krk899dYZLeA==`) matched `releases.json` of Platform Kit at 1ef89079 and the value the orchestrator gave. sha256 `1957B024A45D39F0E5B87319EE29C25E8C357D6FA6895D8F283445B017515996`, 75776 bytes. Tag `licensing-v0.7.1` is 7d77eb51, an ancestor of 1ef89079.
- `tsc --noEmit -p .` in `apps/site-gateway`: exit 0.
- `vitest run src/licensing src/api src/components src/installer`: 56 files, 1446 tests passed, 2 expected-fail, exit 0.
- Not run: the kit's `runLicenseContract` and `tools/check-vendored-licensing.mjs`.

## Result in one line

The gateway needs no source change for 0.7.1. Every `@platform/licensing` import in `apps/site-gateway` comes from the main entry, and the main entry is byte-identical between 0.6.1 and 0.7.1. The release adds only the new subpath `@platform/licensing/adapter`, which the gateway does not import. The migration is a version pin, a tarball and a lockfile update.

## Which version the repo really uses

| Place                                           | Value                                                                                                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/site-gateway/package.json`                | `"@platform/licensing": "0.6.1"`                                                                                                                    |
| root `package.json`, `pnpm.overrides` (line 55) | `file:vendor/platform/platform-licensing-0.6.1.tgz`                                                                                                 |
| `vendor/platform/`                              | `platform-licensing-0.6.1.tgz`                                                                                                                      |
| `pnpm-lock.yaml`                                | lines 27, 799-800, 4243-4244, 15528: `platform-licensing-0.6.1.tgz`, integrity `sha512-nw/whWzc...QYlw==` (equals `releases.json` 0.6.1 in the kit) |

So the orchestrator is right: the current kit is 0.6.1. One thing to know: the `node_modules/@platform/licensing` that the shared junction exposes in this worktree is 0.5.2 (it points into the other worktree's pnpm store). Tests run here therefore exercise 0.5.2, not 0.6.1. That is enough for the gateway, which uses only 0.5.x-era functions, but it is not evidence about 0.7.1.

## Where 0.7.1 comes from

Platform Kit repo, `D:\Claude\Platform Kit` (read-only use). Commit `8d3aea7` ("licensing 0.7.1: sanitised causes everywhere, save must return true, ...") sets `packages/licensing/package.json` to 0.7.1. It exists only on branch `fix/adapter-round4`; there is no tag `licensing-v0.7.1` and `releases.json` has no 0.7.1 entry yet (newest listed: 0.7.0). Tags present: up to `licensing-v0.7.0`. Release steps are in the kit's `docs/releasing.md`.

## API diff 0.6.1 to 0.7.1 (from `git diff licensing-v0.6.1 8d3aea7 -- packages/licensing`)

Files changed: `CHANGELOG.md`, `README.md`, `package.json`, `tsup.config.ts`, `src/adapter.ts` (new, 386 lines), `src/adapter.test.ts` (new). Nothing else under `src/`. `src/index.ts`, `src/types.ts`, `src/license-check.ts` and every other source file are unchanged, so no export of the main entry was added, renamed or removed.

New in `package.json`: the `./adapter` export (ESM and CJS with types). New in `tsup.config.ts`: the adapter entry.

`@platform/licensing/adapter` exports (new since 0.6.1; 0.7.0 was never adopted by anyone): `LicenceRefusal`, `LicenceBackoff`, `LicenceUnavailable`, `SafeCause`, `safeCause`, `TransportResponse`, `parseRetryAfter`, `classifyResponse`, `KeyStore`, `MAX_TIMER_MS`, `SaveStatus`, `saveKeySet`, `saveIfNewer`, `createMemoryKeyStore`, `LicenceAction`, `LicenceDecision`, `decide`, `decideError`, `LicenceCheckerOptions`, `LicenceChecker`, `createLicenceChecker`.

The three points the orchestrator named, as they stand in 0.7.1 (changelog "BREAKING compared with 0.7.0", relevant only to someone who used 0.7.0):

- `KeyStore.save(next, expectedIssuedAt)` returns `boolean | Promise<boolean>`; only an explicit `true` means saved, anything else is `lost_race`.
- `safeCause(e, depth = 1)` returns `{ name, message, code, cause? }`; `LicenceUnavailable.cause`, `decision.cause` and `saveError` carry that, never the raw client error.
- `decide(outcome)` returns `{ action: 'grant' | 'close' | 'hold', ... }` (grant for `active`, close only for a verified `inactive`, hold for `outage` and `rejected`); `check()` decides before it saves and waits for the save at most one `storeTimeoutMs`.

None of these is a change to a symbol the gateway imports.

## Migration table (every `@platform/licensing` import in the gateway)

| File:line                                                                                                        | Imports                                                                                                                                                                                                                            | Change for 0.7.1              | Risk                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/licensing/licence-manager.ts:4-16`                                                                          | `acceptKeySet`, `createAccessResolver`, `evaluateLicense`, `fromBase64Url`, `generateSigningKeyPair`, types `AccessDecision`, `KeySet`, `LicenseEnvelope`, `LicenseEvaluation`, `LicensePayload`, `SignedKeySet`, `VerifierMemory` | none                          | none: main entry unchanged. Revocation counter (3 answers, 45 min gap, 1 h span) lives here and is not touched |
| `src/licensing/licence-store.ts:4-10`                                                                            | `EMPTY_MEMORY`, types `KeySet`, `LicenseEnvelope`, `SignedKeySet`, `VerifierMemory`                                                                                                                                                | none                          | none. This is the gateway's own store, not the kit `KeyStore`; its `save` is not subject to the boolean rule   |
| `src/licensing/licence-client.ts:1`                                                                              | `signRequest`, types `LicenseEnvelope`, `SignedKeySet`                                                                                                                                                                             | none                          | none                                                                                                           |
| `src/licensing/trusted-clock.ts:2`                                                                               | type `VerifierMemory`                                                                                                                                                                                                              | none                          | none                                                                                                           |
| `src/licensing/trusted-clock.test.ts:3`                                                                          | `EMPTY_MEMORY`, type `VerifierMemory`                                                                                                                                                                                              | none                          | none                                                                                                           |
| `src/licensing/licence-manager.test.ts:13-21`                                                                    | `EMPTY_MEMORY`, `acceptKeySet`, `canonicalize`, `evaluateLicense`, `generateSigningKeyPair`, `signKeySet`, `toBase64Url`                                                                                                           | none                          | none                                                                                                           |
| `src/test-support/parent-double.ts:2-13`                                                                         | `MAX_CLOCK_SKEW_MS`, `generateSigningKeyPair`, `signKeySet`, `signLicense`, `verifyRequestSignature`, types `KeySet`, `LicenseEnvelope`, `LicensePayload`, `PublicKeyEntry`, `SignedKeySet`                                        | none                          | none                                                                                                           |
| `src/components/module-access-resolver.ts:1`                                                                     | type `AccessDecision`                                                                                                                                                                                                              | none                          | none                                                                                                           |
| `src/components/hard-lock.ts:307`, `src/components/inbox-processor.ts:22`, `src/licensing/licence-manager.ts:33` | comment mentions only                                                                                                                                                                                                              | none                          | none. `hard-lock.ts` is owned by chat 5 (PR #278) and needs no edit                                            |
| `src/core/signed-json.ts:7`, `src/database/schema.sql:119`, `README.md:107`                                      | comment/doc mentions only                                                                                                                                                                                                          | none                          | none                                                                                                           |
| `apps/site-gateway/package.json:28`                                                                              | pin `0.6.1`                                                                                                                                                                                                                        | change to `0.7.1`             | low, done when KIT_SHA arrives                                                                                 |
| root `package.json:55` (`pnpm.overrides`)                                                                        | `file:vendor/platform/platform-licensing-0.6.1.tgz`                                                                                                                                                                                | change to `...-0.7.1.tgz`     | low: forgetting this override leaves pnpm on 0.6.1 while the gateway says 0.7.1                                |
| `pnpm-lock.yaml` lines 27, 799-800, 4243-4244, 15528                                                             | 0.6.1 tarball path and integrity                                                                                                                                                                                                   | regenerated by `pnpm install` | medium: the lockfile diff must contain only the licensing lines (see checks below)                             |

No code in the gateway uses `decide`, `KeyStore`, `safeCause`, `createLicenceChecker` or any other adapter symbol, so there is no code commit in this branch beyond the doc. The gateway keeps its own check and revocation logic; adopting the kit adapter would be a separate, deliberate change (it would replace behaviour, including the revocation counter) and is not part of this migration.

## Risks

- Not run against 0.7.1. The installed `@platform/licensing` in this worktree is 0.5.2 through a shared junction; no tarball was vendored, no lockfile touched. The conclusion above rests on the kit's git diff, which shows the main entry unchanged. The proof is the test run in the step list below.
- 0.7.1 is unmerged in the kit (branch `fix/adapter-round4`), untagged and not in `releases.json`. Vendor only a tarball packed from a merged, tagged commit, or the integrity check in CI cannot pass.
- The kit's own working copy has uncommitted money 0.2.2 changes on branch `fix/money-round-half-away`. Do not pack from that checkout; use a clean checkout of KIT_SHA.
- This repo has no vendor-integrity step in `.github/workflows/ci.yml` yet (no `vendor`/`platform` match in the workflows). Adding the kit's proposed step (`docs/consumer-vendor-integrity-step.md`) is a separate decision; its `KIT_SHA` there is `eb18a1ed...` and lists releases only up to 0.6.1, so it would reject a 0.7.1 tarball until bumped.
- Dependency footprint: 0.7.1 `package.json` differs from 0.6.1 only in version and the `./adapter` export. Confirm the vendored tarball has no new runtime dependencies (see step 7).

## What to do when KIT_SHA arrives

1. In the kit, on a clean checkout of KIT_SHA, confirm: tag `licensing-v0.7.1` exists, `releases.json` lists `platform-licensing` 0.7.1, `packages/licensing/package.json` says 0.7.1.
2. Get the tarball: either the one the orchestrator provides (path, size, hash) or `pnpm build` then, in `packages/licensing`, `pnpm pack --pack-destination D:\ClaudeData\pk-master-pack-0.7.1`. Name: `platform-licensing-0.7.1.tgz`.
3. Hash it in Node (not through PowerShell redirection): `node -e "const c=require('crypto'),f=require('fs');const b=f.readFileSync(process.argv[1]);console.log(b.length,'sha512-'+c.createHash('sha512').update(b).digest('base64'))" <tgz>` and compare with the `releases.json` entry. Optional second check, from a kit checkout: `node tools/check-vendored-licensing.mjs --ref <KIT_SHA> <tgz>` (exit 0 means identical).
4. In this worktree: copy the file into `vendor/platform/` with a file copy (Copy-Item), remove `vendor/platform/platform-licensing-0.6.1.tgz` with `git rm`.
5. Edit `apps/site-gateway/package.json` line 28 to `"@platform/licensing": "0.7.1"` and root `package.json` line 55 to `file:vendor/platform/platform-licensing-0.7.1.tgz`.
6. Run `pnpm install` from the worktree root (not `--force`, not `--frozen-lockfile`, since the lockfile must change). Then `git diff --stat pnpm-lock.yaml`: expect only the five licensing lines (0.6.1 path replaced by 0.7.1, new integrity equal to the `releases.json` value). Anything else in the lockfile diff means stop and look. Do this in a worktree with its own node_modules, not through the shared junction (a reinstall would rewrite the other worktree's install).
7. Inspect the vendored package: `tar -xOf vendor/platform/platform-licensing-0.7.1.tgz package/package.json` shows `"version": "0.7.1"` and the same dependencies as 0.6.1, and `tar -tf` lists `dist/adapter.js`.
8. Checks, from `apps/site-gateway`: `node node_modules/typescript/bin/tsc --noEmit -p .` and `node node_modules/vitest/vitest.mjs run src/licensing --testTimeout=120000 --maxWorkers=2`. Then the kit's contract test against the installed version: `runLicenseContract` from `@platform/licensing/contract`, if the gateway wires it (it is the kit's rule for licensing bumps; a gateway test that calls it is not in the repo today, so run it once in a scratch test, do not commit it unless wanted).
9. Commit: lockfile, both `package.json` files, new tarball, removed tarball. Subject along the lines of "Vendor @platform/licensing 0.7.1"; the body says it is a pin bump with no source change and quotes the kit SHA and the tarball sha512.
10. Run `gitleaks detect --source . --log-opts="d3b2b8a0..HEAD" --no-banner --redact` (own command, must exit 0). Do not push or merge from this branch without the owner's go-ahead.
