# Audit exceptions (temporary)

Owner decision 2026-12-09: the CI security gate stays green with these findings allowed, and the
dependencies are updated in a separate round with a full build and test pass. Nothing here is fixed;
each row is a known, accepted exposure.

Deadline (owner decision 2026-12-17): every row is removed **before production, in December 2026**. The
order and the plan per package are in [`major-upgrades-plan.md`](./major-upgrades-plan.md).

One exception to that deadline, relayed on 2026-12-21 by the orchestrator session as the owner's decision
(chat answer "move the deadline to the Expo upgrade"; not confirmed by the owner in this session):
CVE-2026-144291 (glob 7, a dependency of the Expo CLI used by `apps/owner-mobile`) stays on the allowlist
until the Expo SDK upgrade of the owner app, which must land **before that app's first store release**. The
server does not depend on it: the production server release is not blocked by this row. The steps are in
[`../deps/major-plan.md`](../deps/major-plan.md#expo-sdk-upgrade-owner-mobile).

The same rule covers CVE-2026-124078 (plist 3.1.1, GHSA-rwwr-mcmf-whxp), added 2026-12-22 after it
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

CVE-2026-133245 (parse5 7.3.0, GHSA-wp8c-jm64-5g84, high, denial of service in the HTML parser) is added the
same day for the same reason: the "Audit development dependencies" step (`--audit-level=high`) went red on it.
It is a development dependency only: `parse5` comes in through `jsdom` 24.1.3 (admin-web, guest-web, pos-web)
and 25.0.1 (kds-web) and `vitest`, the test environment that parses our own test HTML. It does not run in any
built app or on the server. Why not fix it now: parse5 8 is ESM-only and `jsdom` before 27.4 loads it with
`require()`; the first jsdom that depends on parse5 8 is 27.4, which needs Node 20.19 or newer, so the fix is a
jsdom major move in four apps (not run; read from the package manifests). Deadline: the jsdom upgrade
together with the Node 20.19 pin, before production; it is tracked in
[`../deps/major-plan.md`](../deps/major-plan.md) next to the jsdom 31 note. Same source of the decision as above:
relayed by the orchestrator session, not confirmed by the owner in this session.

CVE-2026-137058 (cron-parser 4.9.0, GHSA-r9w7-75q6-r884, moderate, CVSS 5.3) is added 2026-12-22. The
advisory was published 2026-12-21 and turned the production audit red on master `63b294a1`, with no change
in our code. The reported "high" in the audit summary is plist, which is allowed above and still counted
there; cron-parser is the only advisory the audit lists. It is a production dependency: `bullmq` 5.81.3 in
`apps/cloud-api` and `apps/cloud-worker` depends on `cron-parser` `^4.9.0`. Why it is not reachable from
outside: the bug is heap exhaustion when `CronExpressionParser.parse()` expands a crafted cron field, and
every pattern we pass to BullMQ is a string literal in `apps/cloud-worker/src/workers/index.ts` (`0 3 * * *`,
`*/15 * * * *`, `* * * * *`, `0 * * * *`); no pattern comes from a request, a tenant setting or the database
(checked by reading the worker and by grepping `repeat` and `pattern` in the two apps; not run). Why not fix
it now: only cron-parser 5.10.1 and later are patched, and `bullmq` 5.x calls the cron-parser 4 API
(`parseExpression`, seen in `bullmq/dist/cjs/classes/repeat.js`), so an override to 5.x breaks repeatable
jobs; no bullmq 5.x release (up to 5.81.6) takes cron-parser 5. bullmq 6.0.0 depends on cron-parser 5.6.1 and
6.7.15 on 5.10.7, so the fix comes with the bullmq 6 move, see
[`../deps/major-plan.md`](../deps/major-plan.md). Deadline: before production, with the bullmq 6 move. Until
then no cron pattern may come from user input, and a pull request that adds one has to remove this
exception first. Owner decision 2026-12-22, relayed by the orchestrator session: the owner answered "Da,
izuzetak do bullmq 6" to its question (exception for this one advisory only, deadline before production).
This conflicts with the earlier plan that postponed bullmq 6 until after production: the deadline now means
bullmq 6 has to land before production, or the owner has to move the deadline again. Not confirmed by the
owner in this session.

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

Total on 2026-12-22: 4 advisories. Three are in production dependencies: two only through the Expo build
toolchain (glob, plist) and one in the worker queue library (cron-parser, through bullmq); one is a
development dependency (parse5, test tooling). Measured with the allowlist
emptied on master `947d935c` for plist and parse5; glob counted on 2026-12-20; it was 77 on 2026-12-09, 61 of
them in production dependencies. Rows are removed as the upgrades in
[`major-upgrades-plan.md`](./major-upgrades-plan.md) land, so the table below is the current list.

| Package     | Severity | CVE             | GHSA                | Affected       | Fixed in | Prod | Title                                                                                                |
| ----------- | -------- | --------------- | ------------------- | -------------- | -------- | ---- | ---------------------------------------------------------------------------------------------------- |
| glob        | moderate | CVE-2026-144291 | GHSA-c6wh-w8c3-cv3g | <=14.0.5       | >=14.0.6 | yes  | Glob: Absolute `ignore` pattern silently bypassed when `root`/`cwd` path contains braces             |
| plist       | high     | CVE-2026-124078 | GHSA-rwwr-mcmf-whxp | <5.0.1         | >=5.0.1  | yes  | plist has uncontrolled recursion in its binary property-list parser                                  |
| parse5      | high     | CVE-2026-133245 | GHSA-wp8c-jm64-5g84 | >=7.0.0 <8.1.1 | >=8.1.1  | no   | parse5: denial of service through incorrect handling of HTML input (test tooling only)               |
| cron-parser | moderate | CVE-2026-137058 | GHSA-r9w7-75q6-r884 | <=5.10.0       | >=5.10.1 | yes  | cron-parser: unbounded cron field expansion causes heap exhaustion in `CronExpressionParser.parse()` |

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
minimatch (done), glob 7 copies (with the Expo SDK upgrade, see the exception below). Each removes its ids from `pnpm.auditConfig.ignoreCves` and its row above in the same PR,
as in [`major-upgrades-plan.md`](./major-upgrades-plan.md#after-each-upgrade).
