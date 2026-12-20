# Audit exceptions (temporary)

Owner decision 2026-12-09: the CI security gate stays green with these findings allowed, and the
dependencies are updated in a separate round with a full build and test pass. Nothing here is fixed;
each row is a known, accepted exposure.

Deadline (owner decision 2026-12-17): every row is removed **before production, in December 2026**. The
order and the plan per package are in [`major-upgrades-plan.md`](./major-upgrades-plan.md).

- Source: `pnpm audit --json` with `pnpm.auditConfig.ignoreCves` emptied, on the lockfile of branch ci/nas-runner.
- Allowed by CVE: the `ignoreCves` list in the root `package.json`.
- Allowed by step: the "Audit development dependencies" step in `.github/workflows/ci.yml` runs with
  `--audit-level=high`, because pnpm 9.6 cannot ignore advisories that have no CVE id (the two esbuild rows).
- Expo toolchain (tar, image-size, zod in `apps/owner-mobile`): fixed with scoped overrides in the root
  `package.json` (`@expo/cli>tar`, `cacache>tar`, `metro>image-size`, `babel-plugin-react-compiler>zod`) and
  `patches/metro@0.80.12.patch`. image-size 2 no longer accepts a file path, which metro 0.80 passes, so
  the patch reads the file first. Re-check the overrides and the patch together at the next Expo SDK upgrade;
  a newer metro may make them unnecessary (not verified). The zod 4 override only matters if the React Compiler experiment is turned on; it is off today.
- Nest 11 (`apps/cloud-api`): the whole `@nestjs/*` family moved to 11 together, which also moves Express to 5
  and `@nestjs/common` to `file-type` 21. That removed `@nestjs/core` (1 id) and `file-type` (2 ids).
  `@nestjs/swagger` 11 brings `swagger-ui-dist`, which depends on `@scarf/scarf`, a package whose install
  script sends install analytics; `pnpm.neverBuiltDependencies` in the root `package.json` stops pnpm 9 from
  running it (not verified on a full install with scripts).
- Why everything is deferred: the fixes are major-version moves (Nest 10 to 11, zod 3 to 4, react-router 6 to 7,
  Expo and testcontainers chains) or break Vite 5 (an esbuild override already did once).

Total on 2026-12-20: 8 advisories, all in production dependencies (measured with the allowlist emptied; it
was 77 on 2026-12-09, 61 of them in production dependencies). Rows are removed as the upgrades in
[`major-upgrades-plan.md`](./major-upgrades-plan.md) land, so the table below is the current list.

| Package         | Severity | CVE             | GHSA                | Affected          | Fixed in | Prod | Title                                                                                                              |
| --------------- | -------- | --------------- | ------------------- | ----------------- | -------- | ---- | ------------------------------------------------------------------------------------------------------------------ |
| fast-xml-parser | moderate | CVE-2026-141469 | GHSA-7cfw-w2rf-f3jc | <=5.12.0          | >=5.12.1 | yes  | fast-xml-parser: Quadratic-time (ReDoS-class) denial of service in XMLValidator attribute scanner, default options |
| glob            | moderate | CVE-2026-118773 | GHSA-3g3m-2fjr-6pw4 | >=9.0.0 <13.0.7   | >=13.0.7 | yes  | Glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal                                     |
| glob            | moderate | CVE-2026-137196 | GHSA-qxr8-q827-836c | >=13.0.5 <=14.0.5 | >=14.0.6 | yes  | Glob : `ignore` patterns lack the braceExpandMax limit applied to `pattern`                                        |
| glob            | moderate | CVE-2026-144291 | GHSA-c6wh-w8c3-cv3g | <=14.0.5          | >=14.0.6 | yes  | Glob: Absolute `ignore` pattern silently bypassed when `root`/`cwd` path contains braces                           |
| minimatch       | moderate | CVE-2026-118764 | GHSA-g3hv-75wg-m249 | >=7.0.0 <11.0.1   | >=11.0.1 | yes  | minimatch has potential denial of service via globparts amplification                                              |
| minimatch       | moderate | CVE-2026-140006 | GHSA-c859-jr93-m5j4 | >=7.4.0 <=11.0.7  | >=11.0.8 | yes  | minimatch: minimatch.escape() output matches more or less than the literal input                                   |
| uuid            | moderate | CVE-2026-41907  | GHSA-w5hq-g745-h8pq | <11.1.1           | >=11.1.1 | yes  | uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided                                                 |
| fast-xml-parser | low      | CVE-2026-126066 | GHSA-474x-hrwr-fgx4 | <=5.11.2          | >=5.12.0 | yes  | fast-xml-parser: Quadratic CPU consumption scanning unterminated stop-node tags                                    |

## Plan to zero: what blocks each package and by when

Written 2026-12-20 on master `d75c5396`, after the Expo toolchain PR (#170) took the list from 39 ids to 11.
The owner's deadline is "before production, in December 2026" for every row, so the last possible day is
2026-12-31. The dates below are the order the pull requests are planned in, not new owner decisions; each
leaves at least two days of buffer. Nothing in this section was installed or run: "who pulls it in" comes
from walking `pnpm-lock.yaml` from the importers' `dependencies` (the scope of `pnpm audit --prod`), and
"fixed by" comes from `npm view` on 2026-12-20.

| Package (rows)          | Who pulls it in, resolved version                                                                                                                                                                                                                                                    | What blocks it                                                                                                                                                                                                              | Fix and how it is checked                                                                                                                                                                                                                             | Target merge |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| fast-xml-parser (2)     | `fast-xml-parser` 4.5.7 through `react-native > @react-native-community/cli-platform-android` 13.6.9, in owner-mobile and packages/ui-mobile. Build tool.                                                                                                                            | The CLI package pins `4.5.7` exactly, and the fix is in 5.x (a major move). Only an override can reach it.                                                                                                                  | Override `@react-native-community/cli-platform-android>fast-xml-parser` to `^5.12.1`. Check with `expo export --platform android` (it parses `AndroidManifest.xml`) and `npx expo prebuild --no-install` if the project uses it. Same method as #170. | 2026-12-22   |
| uuid (1)                | Four copies. `uuid` 10.0.0 direct in cloud-api (only `v4`, in `correlation-id.middleware.ts`). `uuid` 11.1.1 direct in site-gateway (not affected). `uuid` 8.3.2 through `exceljs` (cloud-api) and `@expo/cli > @expo/rudder-sdk-node`. `uuid` 7.0.3 through Expo's `xcode` package. | The advisory is the missing bounds check in `v3`/`v5`/`v6` when a `buf` is passed. The repository calls only `v4` without a buffer, so it is not reachable here. `exceljs` and `xcode` pin old majors of `uuid` themselves. | Bump the direct dependency in cloud-api to `^11.1.1` (the `v4` call is unchanged). For the `exceljs` and Expo copies add scoped overrides (`exceljs>uuid`, `xcode>uuid`) and check the Excel export tests in cloud-api and `expo export`.             | 2026-12-23   |
| glob (3), minimatch (2) | `glob` 13.0.6 and `minimatch` 10.2.6 through `@fastify/static` 10.1.7 in site-gateway (a direct, exact pin). Older copies through `exceljs > archiver`, through `rimraf` in the OpenTelemetry auto-instrumentations chain, and through `expo > @expo/cli`.                           | `@fastify/static` 10 pins the vulnerable `glob` 13 line. The older copies are pinned by `archiver-utils`, `rimraf`, `@expo/cli` and `@expo/config`, which are not ours to bump, and `glob` 7 to 14 changes its API.         | Move site-gateway to `@fastify/static` 11, which depends on `glob ^14` (fixed from 14.0.6), and run its tests. For the old copies, try scoped overrides and run the Excel export tests, the OpenTelemetry boot test and `expo export`.                | 2026-12-30   |

Two things are open and need the owner if they fail their check:

- **glob and minimatch old copies.** If an override breaks `exceljs` export or the OpenTelemetry chain, the
  remaining choices are to replace the dependent package or to keep that CVE id on the allowlist with a dated
  expiry. That second choice would move the December deadline, so it is the owner's call, not this plan's.
- **Nest 11** is done in the Nest 11 pull request (`@nestjs/core` and `file-type`, three ids).

Order of the pull requests: Nest 11 (done), fast-xml-parser (12-22), uuid (12-23), glob and minimatch (12-30). Each removes its ids from `pnpm.auditConfig.ignoreCves` and its row above in the same PR,
as in [`major-upgrades-plan.md`](./major-upgrades-plan.md#after-each-upgrade).
