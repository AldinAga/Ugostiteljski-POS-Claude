# Large dependency upgrades after production

These four are open Dependabot pull requests that are too big to merge without a plan. None of them
is a security fix: the audit gates pass without them. Written 2026-12-20 from the package files on
master and the Dependabot pull request text; nothing here was installed or run.

## bullmq 5 to 6 (cloud-api, Dependabot #17)

- Needs: a read of the 6.0 changelog for removed options, then the real-Redis tests
  (`notification-worker.redis.test.ts` in cloud-worker and the queue tests in cloud-api) against the
  `redis:7-alpine` container, because mocked tests cannot show a changed job lifecycle.
- Order: after production, in its own pull request; cloud-api and cloud-worker move together because
  both import the library.
- Risk: medium. A changed retry, backoff or `UnrecoverableError` rule would stall notifications
  silently, not fail a build.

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
`docs/security/audit-exceptions.md`). It removes the last allowlist row, CVE-2026-144291.

- Needs: SDK 51 to the SDK that is current when it starts (the target is not chosen here). The Expo CLI
  moves off glob 7 with it. What breaks is unmeasured: `react-native`, `metro` and every native Expo
  module move together, and `patches/metro@0.80.12.patch` plus the Expo overrides in the root
  `package.json` must be re-checked or dropped.
- Order: first, then `@expo/vector-icons` 15 below. Verify with `expo export`, the owner-mobile tests
  and a device build. Which chat does it is the orchestrator's call; the natural owner is the
  owner-mobile chat.
- Risk: high. Native modules and the Metro patch are the likely failures.

## @expo/vector-icons 14 to 15 (owner-mobile, Dependabot #27)

- Needs: the Expo SDK upgrade first. owner-mobile is on Expo 51 and version 15 targets a newer SDK.
- Order: with the Expo SDK upgrade, which also may drop the metro patch and the Expo overrides listed
  in `docs/security/audit-exceptions.md`. Then `expo export` and a device build.
- Risk: high. It is a native-module upgrade and needs a physical-device check.
