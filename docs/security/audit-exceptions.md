# Audit exceptions (temporary)

Owner decision 2026-12-09: the CI security gate stays green with these findings allowed, and the
dependencies are updated in a separate round with a full build and test pass. Nothing here is fixed;
each row is a known, accepted exposure.

Deadline (owner decision 2026-12-17): every row is removed **before production, in December 2026**. The
order and the plan per package are in [`major-upgrades-plan.md`](./major-upgrades-plan.md).

CVE-2026-144291 (glob, GHSA-c6wh-w8c3-cv3g) was on this list until 2026-12-23. GitHub updated the advisory
on 2026-12-21 so that it now covers only glob 14.0.0 through 14.0.5 (read with `gh api
/advisories/GHSA-c6wh-w8c3-cv3g`). The lockfile has glob 14.0.9 and the old 7.1.6 and 7.2.3 copies, none in
that range, and `pnpm audit --prod` with the allowlist emptied no longer lists it. The old glob 7 copies are
deprecated but not flagged; the Expo SDK upgrade still retires them (see
[`../deps/major-plan.md`](../deps/major-plan.md#expo-sdk-upgrade-owner-mobile)). If the advisory is widened
again, the gate turns red and the row has to come back.

One exception to the December deadline, relayed on 2026-12-21 by the orchestrator session as the owner's
decision (chat answer "move the deadline to the Expo upgrade"; not confirmed by the owner in this session):
CVE-2026-124078 (plist 3.1.1, GHSA-rwwr-mcmf-whxp), added 2026-12-22 after it
turned the CI gate red on master. The advisory was published 2026-11-06; it reached the gate later.
Why it is safe to allow: the only path is build tooling (owner-mobile, through expo, `@expo/cli`,
`@expo/config-plugins`, xcode and `simple-plist`), so it never ships in the app or runs on the server, and
it parses only the project's own Expo plist files during a build. The bug is uncontrolled recursion in the
binary plist parser. Why not fix it now: the fix is plist 5, which is ESM-only, while `simple-plist` (latest
1.3.1; 1.4.0 and 2.0.0-rc.0 still ask for `^3.0.5`) loads it with `require()` and expects the plist 3 API,
so an override would break `expo prebuild` (not run; read from the package manifests). Deadline: the same
Expo SDK upgrade, before the owner app's first store release; that upgrade must drop this row too (see
[`../owner-mobile/expo-upgrade-plan.md`](../owner-mobile/expo-upgrade-plan.md)). Relayed by the orchestrator
session as the owner's decision; not confirmed by the owner in this session.

CVE-2026-133245 (parse5 7.3.0, GHSA-wp8c-jm64-5g84, high, test tooling only) was on this list from 2026-12-22
and is removed by the `jsdom` 29.1.1 move (admin-web, guest-web, kds-web, pos-web), which brings parse5 8.1.1.
`pnpm audit --audit-level=high` and `pnpm audit --prod` both exit 0 with the id taken off `ignoreCves`.
`jsdom` 29 needs Node 20.19 or newer, so the root `engines.node` is now `>=20.19.0`.

CVE-2026-137058 (cron-parser 4.9.0, GHSA-r9w7-75q6-r884, moderate, CVSS 5.3) was on this list from
2026-12-22 and is removed by the bullmq 6 move (`apps/cloud-api` and `apps/cloud-worker`, bullmq 6.9.0), which
brings cron-parser 5.10.7 (fixed from 5.10.1). The id is taken off `ignoreCves`. The rule that went with the
exception, that no cron pattern may come from user input, stays good practice: every pattern is still a
string literal in `apps/cloud-worker/src/workers/index.ts`. Owner decision 2026-12-22, relayed by the
orchestrator session: "Da, izuzetak do bullmq 6", deadline before production.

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

Total on 2026-12-23: 1 advisory in production dependencies, plist, only through the Expo build toolchain.
Measured with `pnpm audit --prod --json` and the allowlist emptied on master `6c35a661` (cron-parser was
still listed there and went with the bullmq 6 move); it was 77 on 2026-12-09, 61 of them in production
dependencies. Rows are removed as the upgrades in [`major-upgrades-plan.md`](./major-upgrades-plan.md) land,
so the table below is the current list.

| Package | Severity | CVE             | GHSA                | Affected | Fixed in | Prod | Title                                                               |
| ------- | -------- | --------------- | ------------------- | -------- | -------- | ---- | ------------------------------------------------------------------- |
| plist   | high     | CVE-2026-124078 | GHSA-rwwr-mcmf-whxp | <5.0.1   | >=5.0.1  | yes  | plist has uncontrolled recursion in its binary property-list parser |

### Development-only advisories without a CVE id (plan, nothing upgraded yet)

Measured 2026-12-23 with `pnpm audit --dev --json` and the allowlist emptied. pnpm 9.6 cannot allowlist an
advisory without a CVE id, so these stay visible and the CI development step runs with `--audit-level=high`;
neither is high.

| Package | Severity | Have    | Fixed in | Who pulls it in                                                      | What blocks it                                                                                                                                              | Plan                                                                                                                         |
| ------- | -------- | ------- | -------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| esbuild | moderate | 0.18.20 | >=0.25.0 | `@esbuild-kit/core-utils` and `esm-loader`, from drizzle-kit 0.31.11 | drizzle-kit 0.31.11 is the latest stable and still depends on `@esbuild-kit`; the newest line is 1.0.0-beta.22 (read with `npm view`, not installed or run) | Move drizzle-kit to 1.x when it is stable and the hand-written migrations (see CLAUDE.md) still apply; then re-run the audit |

The esbuild 0.27.7 row (GHSA-g7r4-m6w7-qqqr, low) was on this list until 2026-12-23. It came from tsup 8.5.1
(`packages/ui-mobile` build) and, through the same peer, from ts-jest. The range override
`esbuild@>=0.27.3 <0.28.1` to `>=0.28.1 <1.0.0` moves both to esbuild 0.28.2, a copy the lockfile already had
for `tsx`, so no new package is added. It is a range override on purpose: it cannot touch the 0.25.12 copy
that vite 6 uses, which is what broke Vite 5 the last time an esbuild override was tried. tsup 8.5.1 asks
for esbuild `^0.27.0`, so this goes one minor outside its range; checked on 2026-12-23 in a scratch copy of
`packages/ui-mobile` (tsup 8.5.1, ts-jest 29.4.12, esbuild 0.28.2): `tsup` built the CJS, ESM and `.d.ts`
bundles and the two jest suites (45 tests) passed. Drop the override when tsup moves to 9, which asks for
esbuild `^0.28.2` itself.

## Plan to zero: what blocks each package and by when

Written 2026-12-20 on master `d75c5396`, after the Expo toolchain PR (#170) took the list from 39 ids to 11.
The owner's deadline is "before production, in December 2026" for every row, so the last possible day is
2026-12-31. The dates below are the order the pull requests are planned in, not new owner decisions; each
leaves at least two days of buffer. Nothing in this section was installed or run: "who pulls it in" comes
from walking `pnpm-lock.yaml` from the importers' `dependencies` (the scope of `pnpm audit --prod`), and
"fixed by" comes from `npm view` on 2026-12-20.

| Package (rows) | Who pulls it in, resolved version                                                                                                                                                                                                                                                                                                                                        | What blocks it                                                                                                                                                              | Fix and how it is checked                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Target merge                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| glob (1)       | The last copies are `glob` 7.2.3 and 7.1.6: `exceljs > archiver > archiver-utils` 2.1.0 (cloud-api), `@expo/config`, `@expo/cli` and `react-native` (owner-mobile, ui-mobile). The glob 10 and 13 copies and their `minimatch` 9 and 10 moved to `glob` 14.0.9 and `minimatch` 11.0.19 with scoped overrides (`@fastify/static>glob`, `rimraf@^5>glob`, `cacache>glob`). | These four packages call the glob 7 API (`glob.sync(pattern, options)` and, in the Expo tools, callback forms), and `glob` 14 dropped the callback API and several options. | Measured 2026-12-20 by reading the code: `archiver-utils`, `@expo/config` and `react-native` only call `glob.sync`, which `glob` 14 keeps, so overrides can work for those three. `@expo/cli` 0.18.31 (`build/src/utils/glob.js`) builds `new Glob(...)` and listens for `on("end")` and `on("match")`, an event API that `glob` 14 removed, so an override would break it. The id goes only with an Expo SDK upgrade, so it stays with a new deadline (see the exception below). | Before the owner app's first store release |

Two things are open and need the owner if they fail their check:

- **glob and minimatch old copies.** If an override breaks `exceljs` export or the OpenTelemetry chain, the
  remaining choices are to replace the dependent package or to keep that CVE id on the allowlist with a dated
  expiry. That second choice would move the December deadline, so it is the owner's call, not this plan's.
- **Nest 11** is done in the Nest 11 pull request (`@nestjs/core` and `file-type`, three ids).

Order of the pull requests: Nest 11 (done), fast-xml-parser (done), uuid (done), glob 10 and 13 with
minimatch (done), glob 7 copies (no longer an audit finding since 2026-12-21, see above; they leave with the
Expo SDK upgrade). Each removes its ids from `pnpm.auditConfig.ignoreCves` and its row above in the same PR,
as in [`major-upgrades-plan.md`](./major-upgrades-plan.md#after-each-upgrade).
