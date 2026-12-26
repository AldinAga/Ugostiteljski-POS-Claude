# Large dependency upgrades after production

These four are open Dependabot pull requests that are too big to merge without a plan. None of them
is a security fix: the audit gates pass without them. Written 2026-12-20 from the package files on
master and the Dependabot pull request text; nothing here was installed or run.

## bullmq 5 to 6 (cloud-api, Dependabot #17 and #258)

Done: bullmq 6.9.0 in both apps, with cron-parser 5.10.7 and the allowlist row CVE-2026-137058 removed (see
`docs/security/audit-exceptions.md`). The rest of this section is the plan it was done from; it is kept for the
list of what changed in 6.0.0.

Deadline was: before production, with the bullmq 6 move (owner decision 2026-12-22, relayed by the orchestrator).

- Needs: the 6.0.0 breaking changes below, then the real-Redis tests
  (`notification-worker.redis.test.ts` in cloud-worker and the queue tests in cloud-api) against the
  `redis:7-alpine` container, because mocked tests cannot show a changed job lifecycle.
- Order: after production, in its own pull request; cloud-api and cloud-worker move together because
  both import the library and share one Redis (Dependabot #258 only bumps cloud-api and must not
  be merged alone: a v6 producer next to a v5 worker is a mixed pair on one queue).
- Risk: medium to high. A changed retry, backoff or schedule rule would stall notifications and
  fiscal-adjacent daily jobs silently, not fail a build.

What breaks here, from the 6.0.0 release notes against the code (read 2026-12-21, nothing run):

| 6.0.0 change                                                                                    | Where it hits us                                                                                                                                                           | Action                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Legacy repeatable jobs removed (`repeat` option on `Queue#add`)                                 | `cloud-worker/src/workers/index.ts` lines 158, 176 and 194: crash-report prune (`0 3 * * *`), owner daily summary (`*/15 * * * *`) and the parent-link feeds               | Move to `upsertJobScheduler(id, { pattern }, { name, data, opts })`. The scheduler id replaces the fixed `jobId`; calling it on every start stays idempotent                                    |
| Existing repeat keys in Redis                                                                   | Production Redis will already hold v5 repeatable entries                                                                                                                   | Remove them with `removeRepeatableByKey` in a v5 release before the upgrade, or the old keys linger next to the new schedulers and fire twice                                                   |
| `Queue#client`, `Worker#blockingClient`, constructor `connection` replaced by a backend factory | `cloud-worker/src/queue/index.ts` (lines 16 and 139) and `cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts` pass an ioredis instance as `connection` | Read the v6 constructor docs first: whether an ioredis instance is still accepted, and how the shared connection and the `prefix` option (`ugpos:jobs:`, see `redis-config.test.ts`) are passed |
| ioredis is no longer installed with bullmq                                                      | Both apps already list `ioredis ^5.4.1` directly                                                                                                                           | None, but keep the version inside bullmq's peer range                                                                                                                                           |
| `Worker#resume()` is async                                                                      | No call found in cloud-worker                                                                                                                                              | Check again at upgrade time                                                                                                                                                                     |
| `Job#discard()` removed, `debounce` removed                                                     | No use found; `UnrecoverableError` is already what the workers throw                                                                                                       | None                                                                                                                                                                                            |
| `paused` state removed from `getJobCounts()`                                                    | `cloud-worker/src/health/index.ts` reads queue state                                                                                                                       | Check that the health endpoint does not read a `paused` count                                                                                                                                   |

Steps for the single pull request: (1) in a v5 release, remove the three legacy repeatables;
(2) bump bullmq in cloud-api and cloud-worker together; (3) replace the three `add({ repeat })`
calls with `upsertJobScheduler`; (4) adjust the connection construction; (5) run both real-Redis
tests and add one that proves the schedulers exist after a restart and do not double-register.

## react and react-dom 18 to 19 (pos-web, Dependabot #7)

- Needs: a decision on Next and React together (the apps are on React 18.3), then the test suites of
  every web app, because `react-router`, Testing Library and the UI packages must all support 19.
- Order: after production, one app at a time starting with the smallest (guest-web), the shared
  `packages/ui-*` first.
- Risk: high. Ref and effect behaviour changed, and a mismatch between apps splits the shared
  packages across two React versions.

## eslint 9 to 10 and @eslint/js 10 (site-gateway, cloud-api, pos-web, Dependabot #13, #9, #20)

- Needs: every ESLint plugin in use must declare ESLint 10 support, then `pnpm lint` over the whole
  workspace.
- Order: after production, one pull request per app (pos-web, then site-gateway, then cloud-api,
  which goes last and through the orchestrator because another chat edits it).
- Risk: low for runtime, medium for CI: the failures are rules and config, not behaviour.
- Node: ESLint 10 needs Node `^20.19`, `^22.13` or `>=24`. CI runs Node 20 (latest 20.x, so it
  passes), but the root `engines` of `>=20.12` must go to `>=20.19` in the same change.

Measured on 2026-12-21 for pos-web, in an isolated install (ESLint 10.17.0, `typescript-eslint`
8.70.0, 180 files). Nothing was changed in the repository.

- ESLint 8 goes straight to 10; there is no need to stop at 9.
- `eslint-plugin-react-hooks` 4.6.2 does not load on ESLint 10 (`context.getSourceCode is not a
function`). It must move to 7.1.1, and `eslint-plugin-react-refresh` to 0.5.8 (its peer is
  `^9 || ^10`).
- With those plugins and the same two rules as today (`rules-of-hooks` as error, `exhaustive-deps`
  as warning) the result is 0 findings. A probe file with a conditional hook, a missing dependency
  and an unused variable is caught by all of them, so the 0 is not an empty run.
- `eslint.config.js` spreads `reactHooks.configs.recommended.rules`. In version 7 that set adds the
  React Compiler rules and gives 10 new errors in pos-web (`set-state-in-effect` 9, `globals` 1,
  for example `AddDeviceDialog.tsx`, `TablesPage.tsx`, `useApprovalRequest.test.tsx`). Keep the
  behaviour by naming the two rules explicitly in `eslint.config.js`; adopting the compiler rules is
  a separate decision. That edit needs the owner, because the config-protection hook blocks changes
  to `eslint.config.js`.
- site-gateway and cloud-api were not measured.

## Expo SDK upgrade (owner-mobile)

This one has a deadline: before the owner app's first store release (see the exception in
`docs/security/audit-exceptions.md`). It must remove the allowlist row CVE-2026-124078 (plist 3.1.1 through
`xcode > simple-plist`; whether the new SDK's toolchain still pulls plist below 5.0.1 is not checked, so run
`pnpm audit --prod` with the allowlist emptied after the upgrade). The glob row (CVE-2026-144291) is already
gone: GitHub narrowed that advisory on 2026-12-21 to glob 14.0.0 through 14.0.5 only.

- Needs: SDK 51 to the SDK that is current when it starts (the target is not chosen here). The Expo CLI
  moves off glob 7 with it. What breaks is unmeasured: `react-native`, `metro` and every native Expo
  module move together, and `patches/metro@0.80.12.patch` plus the Expo overrides in the root
  `package.json` must be re-checked or dropped.
- Order: first, then `@expo/vector-icons` 15 below. Verify with `expo export`, the owner-mobile tests
  and a device build. Which chat does it is the orchestrator's call; the natural owner is the
  owner-mobile chat.
- Risk: high. Native modules and the Metro patch are the likely failures.

## jsdom 24/25 to 27.4 or newer (admin-web, guest-web, pos-web, kds-web)

Done in the `jsdom` 29.1.1 pull request: it removed the allowlist row CVE-2026-133245 (parse5 7.3.0, a
test-tooling dependency; see `docs/security/audit-exceptions.md`) and set the root `engines.node` to
`>=20.19.0`. The notes below are kept for the next jsdom move.

- Needs: Node 20.19 or newer in CI and `engines` (jsdom 27.4 and later ask for `^20.19.0 || ^22.12.0 || >=24`),
  because parse5 8 is ESM-only and jsdom loads it through `require()`. jsdom 31 asks for Node 22.22 or 24.15,
  which is why Dependabot #249 was closed; 27.4 to 29 stays within Node 20.19.
- Order: after the vitest 4 move (done). Run each app's `npx vitest run`; unmeasured which tests depend on
  jsdom behaviour that changed between 24 and 27.
- Risk: medium. Test-only, but four apps change at once.

Plan for the one PR (written 2026-12-22; facts from `npm view` and the repo, nothing installed or run):

1. Target `jsdom` ^29.1.0 in the four apps (`apps/admin-web`, `apps/guest-web`, `apps/pos-web` on ^24, `apps/kds-web` on ^25).
   It depends on `parse5` ^8.0.1, which resolves to 8.1.1, the fixed version. 29.x asks for Node
   `^20.19.0 || ^22.13.0 || >=24`; vitest 4.1.12 accepts any jsdom (`peerDependencies.jsdom` is `*`).
   Do not take jsdom 30 or 31: 30 and later need Node 22.22 or 24.15.
2. Node pin: prefer Node 22 (jsdom 29 accepts `^22.13`). Node 20 left support in April 2026, so pinning
   20.19 would fix the test tooling and keep an unsupported runtime. CI sets `NODE_VERSION: 20` in
   `.github/workflows/ci.yml` and `release.yml`; the `ubuntu-latest` image (ubuntu-26.04, image 20261214.36)
   has no Node 20 in its toolcache (22.24.0, 24.24.0, 26.15.0 only), so setup-node downloads the newest 20.x,
   which is 20.19 or newer, but the CI log does not print the resolved version (read 2026-12-22). Set
   `NODE_VERSION: 22` and put `"node": ">=22.13.0"` in the `engines` of the four apps and the root
   `package.json` (admin-web has `>=18.0.0` today). Moving CI to 22 also moves what the services are tested on:
   check the NAS and the Dockerfiles for the Node the server runs on first; I found no `FROM node` line in a
   root Dockerfile, the deploy images were not searched.
   This step edits `.github/workflows/*.yml`. The orchestrator's token has no `workflow` scope, so it cannot
   merge that part: the owner has to merge it, or push the workflow change with a token that has the scope.
   The rest of the PR (jsdom, lockfile, engines, audit row) does not touch workflow files and can be merged by
   the orchestrator, but then CI would still run Node 20 until the workflow change lands.
3. Lockfile: `pnpm install --lockfile-only`, then confirm `parse5` 7.x is gone from `pnpm-lock.yaml`
   (`pnpm why parse5`). Only the jsdom subtree and parse5 may change.
4. Check: each app's `npx vitest run` before and after, same failure set; Playwright tiers unaffected (they do not use
   jsdom). Then remove CVE-2026-133245 from `pnpm.auditConfig.ignoreCves` and its row in
   `docs/security/audit-exceptions.md` in the same PR, and confirm `pnpm audit --audit-level=high` exits 0.
5. Rollback: revert the PR; jsdom 24/25 and the allowlist row come back together.

Not done: the PR is not opened, and no test was run on jsdom 27.4 or newer. The local machine is on Node 24, so a
Node 20.19 run has to come from CI.

## @expo/vector-icons 14 to 15 (owner-mobile, Dependabot #27)

- Needs: the Expo SDK upgrade first. owner-mobile is on Expo 51 and version 15 targets a newer SDK.
- Order: with the Expo SDK upgrade, which also may drop the metro patch and the Expo overrides listed
  in `docs/security/audit-exceptions.md`. Then `expo export` and a device build.
- Risk: high. It is a native-module upgrade and needs a physical-device check.
