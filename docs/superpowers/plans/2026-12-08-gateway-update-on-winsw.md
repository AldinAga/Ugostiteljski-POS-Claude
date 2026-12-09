# Gateway field update on the WinSW service (Tok 1, deo C)

> For agentic workers: use superpowers:subagent-driven-development. Steps use checkbox syntax.

**Goal:** A gateway installed by `UgostiteljskiPOS-Gateway-Setup.exe` can update itself in place and
roll back, without `node-windows`, without stopping its own host, and without leaving `current`
pointing at a version that never came up.

**Why (verified by two read-only reviews, 2026-12-08):**

- `NodeWindowsServiceController` (`src/update/update-installer.ts`) imports `node-windows`, which the
  production stage drops, and targets service `ugostiteljski-pos-site-gateway`, not
  `UgostiteljskiPOS-Gateway`. The import fails only after `installVersion` has swapped `current`, so
  the update ends with the new version on disk, the old process running, and no rollback.
- `restart()` would stop its own host, so a "start" step could never run.
- `UPDATE_CURRENT_VERSION` in `.env` is never rewritten after an update, so the worker re-offers the
  same version.
- No code produces an update zip; `installVersion` copies a bundle without checking it is complete.

**Design:** exit with `RESTART_EXIT_CODE` (75, `src/core/shutdown.ts`); the service recovery actions
(`failureflag 1`, 5/10/60 s) restart the host, which runs `current\dist\main.js` through the junction.
Verification moves across the restart through a marker file.

**Out of scope (owner decisions):** who holds the Ed25519 private key and signs manifests; the
cloud-api route that serves `/updates/...`; key rotation (`keyId`); changing `node.exe` (needs a new
Setup.exe). Say so in the README; do not invent them.

## Task 1 — restart by exit code, verify after the restart (files: `src/update/*`, `src/main.ts`, `src/core/shutdown.ts`, their tests)

- [ ] Replace `NodeWindowsServiceController` with a controller whose `restart()` calls the shutdown
      helper with `RESTART_EXIT_CODE`; delete `node-windows` usage, `node-windows.d.ts`, and the
      `serviceName` / `serviceScriptPath` wiring.
- [ ] Before `installVersion`, write `{root}\data\update-pending.json` `{from, to, bootCount, deadline}`
      atomically. Order: write marker, back up, `installVersion`, exit 75.
- [ ] On boot, if the marker exists: run the readiness check against the real port (`PORT` from the
      environment, default 3100) with the marker's deadline. Success: delete marker, rewrite
      `UPDATE_CURRENT_VERSION` in `.env` atomically, prune old backups. Failure, or `bootCount` above 3:
      `pointCurrentAt(from)`, delete marker, exit 75 again. A rollback never loops: if `from` is also
      pending-marked, log and stay up.
- [ ] `installVersion` refuses a bundle missing `dist/main.js`, `node_modules`, `package.json`,
      `web/pos` or `web/kds`, and writes the version folder under a temporary name, renamed on success
      (no half-built folder under a real version name).
- [ ] Disk-space gate: at least 3 times the bundle size, never skipped silently when `statfs` fails
      (the update is deferred with an honest reason).
- [ ] Tests mutation-checked: delete the marker check and the rollback test must fail.

## Task 2 — build an update zip from the installer stage (files: `installer/build.mjs`, `installer/build.test.mjs`, README section)

- [ ] After the stage is verified, `node installer/build.mjs --update-zip` writes
      `out/update/bundle-<version>.zip` (the contents of `stage/app` without `installer-defaults.json`),
      its SHA-256, and an UNSIGNED `manifest.unsigned.json` template. It never reads or needs the
      private key.
- [ ] The manifest template carries `version` (from `apps/site-gateway/package.json`), `bundleSha256`,
      `bundleBytes`, and `nodeAbi` (`process.versions.modules` of the bundled node). Refuse to build if
      the zip's `package.json` version differs from the manifest version.
- [ ] Tests for the zip step; the path-length guard still passes.

## Done when

`npx vitest run` in `apps/site-gateway` and `node --test installer/build.test.mjs` pass; README's
"known gaps" no longer lists the restart or the missing `node_modules`/`web/`, and still lists the
signing pipeline and the `/updates` route as open. Not verified on a real Windows service: say so.
