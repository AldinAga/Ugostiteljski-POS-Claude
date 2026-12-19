# Major upgrades that hold the audit allowlist

Companion to [`audit-exceptions.md`](./audit-exceptions.md). That file lists what is allowed through the
CI security gate; this one says what it takes to stop allowing it, in which order, and how much each item
actually exposes us today. Nothing in this document changes a package.

Baseline: `master` at `e9651284` (2026-12-17), lockfile as resolved there plus PR #105 (semver override).

## Deadlines

The allowlist has no per-item deadline. The owner decision of 2026-12-09 deferred the work to "a separate
round with a full build and test pass". On 2026-12-17 the owner set the deadline for every upgrade in this plan (six packages, plus Vite 6 added
the same day): **before production, in December 2026**. Each upgrade is its own pull request and removes its entries
from the allowlist in the same change. The order below is the order of the pull requests.

| Order | Items                                                              | Deadline                   |
| ----- | ------------------------------------------------------------------ | -------------------------- |
| 1     | react-router 7                                                     | before production, 2026-12 |
| 2     | zod 4 and the unused copy in admin-web                             | before production, 2026-12 |
| 3     | undici and busboy via testcontainers 11 (done in #113)             | done 2026-12-17            |
| 4     | tar 8 and image-size 2 (Expo/RN chain, checked with `expo export`) | before production, 2026-12 |
| 5     | Vite 6 with a newer vitest (after 1 and 2, same web apps)          | before production, 2026-12 |

## Summary

How to read it: "prod runtime" means code that runs inside a deployed service or inside the browser of a
user. "Build tool" means a CLI that runs on a developer or CI machine and is never shipped.

| Package      | Resolved now | Fixed in | Allowlist rows | Who pulls it in (prod dependency graph)                                                               | Where it runs              | Vulnerable code reachable?                                         | Break risk | Order |
| ------------ | ------------ | -------- | -------------- | ----------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------ | ---------- | ----- |
| react-router | 6.30.6       | 7.18.3   | 4              | `react-router-dom` in pos-web, kds-web, guest-web                                                     | prod runtime (browser)     | Partly: the trailing-slash ReDoS yes (any URL), the other three no | low        | 1     |
| zod          | 3.25.76      | 4.6.6    | 1              | direct in cloud-api, cloud-worker, packages/config (admin-web declares it, never imports it)          | prod runtime (server boot) | No: only startup config validation, no collection schemas          | low        | 2     |
| tar          | 6.2.1        | 8.0.2    | 25             | owner-mobile > `expo` > `@expo/cli`                                                                   | build tool                 | Only if someone extracts an untrusted archive with the Expo CLI    | medium     | 4     |
| image-size   | 1.2.1        | 2.0.3    | 2              | owner-mobile and packages/ui-mobile > `react-native` > `@react-native/community-cli-plugin` > `metro` | build tool                 | Only if a malicious image is added to the app's assets and bundled | medium     | 4     |

Row counts come from the table in `audit-exceptions.md`. Together these four packages account for 32 of
its rows. `undici` and `@fastify/busboy` (18 rows) left the table with #113, see section 3.

## How the "who pulls it in" column was produced

`pnpm-lock.yaml` was walked from every workspace importer's `dependencies` and `optionalDependencies`
(not `devDependencies`) through the `snapshots` graph, taking the shortest path to each package. That is
the same scope as `pnpm audit --prod`. Usage claims were then checked in source with grep. Nothing here
was run: no install, build or test.

## 1. react-router 6.30.6 to 7.18.3

**Who:** pos-web, kds-web, guest-web, each through `react-router-dom ^6.26.0`.

**What the apps use.** Only the declarative API: `BrowserRouter`, `Routes`, `Route`, `Navigate`,
`useLocation`, `useNavigate`. No `Link` import was found. No data router (`createBrowserRouter`, `RouterProvider`, loaders,
actions, `redirect()`), no server rendering, no `future` flags set. Every `Navigate` target found is a
literal path (`/`, `/login`, `/pairing`, `/tables`, `/dashboard`).

**Exploitability, per advisory:**

- CVE-2026-139998, ReDoS in `matchPath` / `matchRoutes` trailing-slash handling (high). Reachable: the
  browser matches the current URL on every navigation. Impact is limited to the visitor's own tab
  hanging on a crafted link. guest-web is the public-facing one (guests open it from a QR code), the
  other two run on paired devices.
- CVE-2026-53666, `deserializeErrors()` in SSR hydration (moderate). Not reachable: no SSR.
- CVE-2026-139997, open redirect via tab character in `redirect()` paths (moderate). Not reachable: no
  `redirect()` calls, no data router.
- CVE-2026-53669, open redirect via backslash in `<Link>` and `useNavigate` (moderate). No `Link` import
  was found, and no user-controlled target was found in the `Navigate` calls (all literals). Not verified
  for every `navigate(...)` call.

**Break risk: low.** The API surface above is unchanged between 6 and 7. `react-router-dom` remains
available in 7 as a re-export, so imports need not change. CI runs Node 20, which is what 7 expects; all
three apps are on React 18.3.1.

**Plan:**

1. In 6.30.x, turn on the `future` flags for the v7 behaviours on `BrowserRouter` and run each app's
   suite. This changes behaviour without a major bump and shows what 7 will change.
2. Bump `react-router-dom` to 7.18.3 in the three apps in one PR.
3. Run `npx vitest run` in each app, `npm run test:browser` in pos-web, and open the guest QR flow
   (`/t/:token`, `/meni`, `/poslato`) on staging.
4. Remove the four react-router CVEs from `ignoreCves` and the rows from `audit-exceptions.md`.

**Not verified:** the exact behaviour differences between 6.30 and 7 for relative splat paths and
transitions; step 1 exists to find them.

## 2. zod 3.25.76 to 4.6.6

**Who:** `apps/cloud-api`, `apps/cloud-worker`, `packages/config` import it directly.
`apps/admin-web` lists it in `package.json` but no file imports it. `owner-mobile` also resolves a copy
through `expo > babel-preset-expo > babel-plugin-react-compiler`, which is a build-time Babel plugin.

**What it is used for.** Startup configuration validation only, in four files:
`apps/cloud-api/src/config/config.schema.ts`, `apps/cloud-worker/src/config/index.ts`,
`packages/config/src/env.ts` and `packages/config/src/validation.ts` (plus the test and the site-gateway
installer bundle script). The schemas use `string`, `number`, `boolean`, `enum`, `object`, `coerce`,
`refine`, `superRefine` and `parse`. HTTP request bodies are not validated with zod.

**Exploitability: none today.** CVE-2023-54404 is memory exhaustion while validating oversized
constrained collections. The config schemas define no array, set, record or map, and their input is the
process environment, which an attacker does not control.

**Break risk: low.** Four source files and their tests. The one zod 4 detail visible in the code is
`z.ZodIssueCode` inside `superRefine` in `apps/cloud-worker/src/config/index.ts`, which should be
replaced with the string issue codes zod 4 prefers.

**Plan:**

1. Remove the unused `zod` dependency from `apps/admin-web` (no behaviour change, one fewer path).
2. Upgrade `zod` in cloud-api, cloud-worker and packages/config to 4.x in one PR, fix the four files,
   run `npx jest` in cloud-api (after building `module-registry` and `contracts`), `npx vitest run` in
   cloud-worker and packages/config.
3. The `owner-mobile` copy disappears or stays only through Expo; if it stays, the allowlist entry stays
   until upgrade 4.

**Done in the zod 4 PR.** `cloud-api`, `cloud-worker` and `packages/config` are on `zod ^4.6.6` (resolved
4.6.7), and the unused `zod` is gone from `admin-web`. Source changes: `required_error` became an `error`
function in `cloud-api`'s config schema, `ZodIssueCode.custom` became `'custom'` in `cloud-worker`, and
`packages/config` reads `issue.input` (parsed with `reportInput: true`) because `issue.received` no longer
exists. Checked: `tsc` and build in the three packages, `npx jest` in cloud-api (127 suites, 1726 passed),
vitest in cloud-worker (178 passed, 3 skipped real-Redis tests) and packages/config (39 passed).

**Still open: CVE-2023-54404 stays on the allowlist.** `zod` 3.25.76 is still resolved for owner-mobile
through `expo > babel-preset-expo > babel-plugin-react-compiler` (via `zod-validation-error@2.1.0`, which
asks for `zod ^3.18`). Forcing zod 4 there with an override could break the Expo build, so it is decided
with upgrade 4, which is in the same chain.

**Not verified:** every zod 3 to 4 behavioural difference beyond what the tests above exercise (default
handling, coercion of empty strings, error message text).

## 3. undici 5.29.0 and @fastify/busboy 2.1.1

**Who:** both arrive only through `packages/testing > testcontainers ^10.13.2 > undici > @fastify/busboy`.
`@pos/testing` is not a dependency of any app or package (only its own files reference the name), and it
is test infrastructure. The `undici` 7.30.1 that `apps/site-gateway` resolves through
`@fastify/http-proxy` is outside every advisory range in the table.

**Exploitability: none in production.** The vulnerable code runs only when someone runs the test suites
that use `@pos/testing`.

**Break risk: low.**

**Done in #113 (master 4a5da7df).** `testcontainers` and `@testcontainers/postgresql` in
`packages/testing` moved to `devDependencies` and went from `^10.13.2` to `^11.14.0`. Moving them alone was
not enough: the dev audit (`pnpm audit --audit-level=high`) still walks dev dependencies and the allowlist is
shared, so the 18 CVE ids could only be removed once `undici` itself was patched. `testcontainers` 11.14
depends on `undici ^7.24.5`, which needs no `@fastify/busboy`. Version 12 needs Node 22.22 or newer and CI
runs Node 20. Nothing in the repository imports `testcontainers` yet, so the major bump changed no code.

## 4. tar 6.2.1 to 8.0.2 and image-size 1.2.1 to 2.0.3

Both come from the mobile toolchain and neither runs inside the shipped app.

**tar.** Path: `owner-mobile > expo ~51 > @expo/cli > tar`. 25 allowlist rows, all about reading or
extracting tar archives (path traversal, symlink escape, memory exhaustion). It runs when the Expo CLI
unpacks an archive on a developer or CI machine. Reachable only if that archive is untrusted. The mobile
app binary does not contain it. The 2026-12-09 decision to keep 6.2.1 stands until this upgrade.

**image-size.** Paths: `owner-mobile > react-native > @react-native/community-cli-plugin > metro >
image-size`, and the same chain from `packages/ui-mobile` through `react-native-safe-area-context`. It
reads image headers when Metro bundles assets. The two advisories are infinite loops in JXL, HEIF and
ICNS parsers. Reachable only if a file of those types is added to the app's assets.

**Break risk: medium.** Both are pinned by the Expo SDK 51 and React Native 0.74 toolchain, so the clean
fix is to move owner-mobile to a newer Expo SDK, which is a project of its own (native modules, EAS
build, device testing). A `pnpm.overrides` shortcut is possible for each but each can break the tool
that calls it:

- `tar@<7` to `>=8` can break `@expo/cli` if it uses the old default export or removed functions.
- `image-size@<2.0.3` to `>=2.0.3` can break Metro if it calls the old default export.

**Plan:**

1. Try each override on a branch and run `npx expo export` (or the project's existing mobile build
   command) plus `npx expo prebuild --no-install` if used. Keep it only if both build.
2. If either fails, leave the allowlist entry and plan the Expo SDK upgrade instead.
3. Do not mix this with upgrades 1 to 3: failures here are build-tool failures and should not block them.

**Not verified:** whether `@expo/cli` 0.18 and Metro work with `tar` 8 and `image-size` 2. That is what
step 1 finds out. Neither was tested.

## 5. Vite 5.4.21 to 6.4.6 or newer, with a newer vitest

Added on 2026-12-17 after GHSA-p4f5-76q4-ffq7 (CVE-2026-140097, critical: a network-exposed Vite
development server permits remote code execution) appeared. It affects `>=4.0.0 <6.4.6` and is fixed
only from 6.4.6, so there is no patched 5.x release. It is allowed in `audit-exceptions.md` until this
upgrade lands, together with the other dev-server advisories for Vite that are already there.

**Who:** `vite` 5.4.21 is resolved for the whole workspace. In pos-web, kds-web and guest-web it is the
dev server and the production bundler (`vite`, `vite build`). In admin-web, which is a Next.js app, it
arrives only through `vitest` 1.6.1 and `@vitejs/plugin-react` 4.7.0 for tests. 86 audit paths reach it
in total (the three the CI log lists first go through `@vitejs/plugin-react`, `vitest` and `vite-node`).

**Where it runs:** the dev server runs only on a developer machine. Production serves the output of
`vite build`. The advisory concerns the dev server, so it is not reachable in a deployed app. Note that
pos-web sets `server.host: true`, which makes its dev server reachable from the local network: do not
run it on an untrusted network until this upgrade lands.

**Break risk: medium to high.** `vitest` 1.x belongs to Vite 5, so Vite 6 needs a newer vitest, and
that touches the test setup of every web app. The build config of pos-web also loads
`vite-plugin-pwa` and `@vitejs/plugin-react`.

**Plan:**

1. Do it after upgrades 1 and 2: they change the same three SPAs and the config package, and a failing
   test is easier to attribute when only one of them changed.
2. Move `vite` to 6.4.6 or newer and `vitest` (and `@vitest/coverage-v8`, `@vitest/ui` if present) to
   a release that supports it, in all web apps and `packages/*` that declare them, in one PR.
3. Run `npx vitest run` and `npm run build` in pos-web, kds-web, guest-web, admin-web and the packages;
   `npm run test:browser` in pos-web where Playwright browsers are installed.
4. Remove the Vite and vitest CVE ids that the audit no longer reports from `ignoreCves` and
   `audit-exceptions.md`.

**Not verified:** whether the installed `vite-plugin-pwa`, `@vitejs/plugin-react` and
`vite-plugin-*` versions support Vite 6; which vitest release is the smallest that works with it; how
many test files need changes. None of this was run.

## After each upgrade

- Delete the matching CVE ids from `pnpm.auditConfig.ignoreCves` in the root `package.json` and the rows
  from `audit-exceptions.md`, in the same PR.
- Re-run `pnpm audit --prod` and compare: any id that still appears was not removed by the upgrade.
- Before merging, run `pnpm audit --prod` with `ignoreCves` emptied (a temporary edit, not committed) to
  confirm the new list is exactly what is left.
