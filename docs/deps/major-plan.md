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

- Needs: every ESLint plugin in use must declare ESLint 10 support (`typescript-eslint` 8 does; the
  rest is not checked), then `pnpm lint` over the whole workspace.
- Order: after production, all packages in one pull request, because a mixed 9 and 10 workspace
  makes the shared config fail. pos-web is still on ESLint 8.57 and moves to 9 first.
- Risk: low for runtime, medium for CI: the failures are rules and config, not behaviour.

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
