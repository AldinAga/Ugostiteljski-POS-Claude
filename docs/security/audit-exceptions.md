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

Total on 2026-12-09: 77 advisories (61 reach production dependencies). Rows are removed as the upgrades in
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
