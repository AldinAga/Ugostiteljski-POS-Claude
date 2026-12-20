# Gateway installer: upgrade, signing, Sandbox test (masterplan step 5)

Status check on 2026-12-14 found the installer already built. This plan does not redo it; it records what exists, what is still unproven, and the exact steps for the two open items (upgrade over an installed copy, signing).

## What already exists (do not repeat)

- `apps/site-gateway/installer/gateway.iss`: Inno Setup 6 wizard. Fixed `AppId` (`7E3F5E77-62D5-4C9F-A365-5C92D81E45A1`), `PrivilegesRequired=admin`, `DisableDirPage=yes` (fixed `{autopf}` folder, so an upgrade always lands on the same path), `UpgradeDetected` via the service, `PrepareToInstall` stops the WinSW service and aborts honestly on failure, `RestartPreviousServiceIfNeeded` brings the old service back after an unfinished install, uninstall keeps `data\` and `.env` unless the owner answers Da.
- Signing hook already in `[Setup]`: `#ifdef SignToolName` -> `SignTool` and `SignedUninstaller=yes`. `build.mjs` passes `/Sugpos=<UGPOS_SIGN_COMMAND>` and `/DSignToolName=ugpos` only when `UGPOS_SIGN_COMMAND` is set; without it the build still succeeds and lists the Setup as unsigned.
- `build.mjs` / `build.test.mjs`: pinned Node 24 and WinSW with SHA-256 checks, stage verification, better-sqlite3 smoke test, `--update-zip`.
- Data layout: binaries in `{app}`, everything mutable in `C:\ProgramData\UgostiteljskiPOS\Gateway` (`.env`, `data\`, `logs\`, `installs\<version>`, `current` junction). `configure.ts` merges `.env` (owner values kept, installer-owned keys refreshed), repoints `current`, reinstalls the service with `--upgrade`.
- Boot guard and rollback: `update-pending.json` marker, exit code 75, service recovery actions (plan `2026-12-08-gateway-update-on-winsw.md`).
- Update signing tools (Ed25519, ADR-0021) in `installer/signing/`. These are not Authenticode.
- Windows Sandbox run of 2026-12-08 (`docs/runbooks/gateway-setup-manual-checklist.md`): silent install, service settings, firewall, ACL, process-kill recovery, marker rollback, one deliberate install failure.

## What is not proven

1. M10, upgrade of a Setup over an installed Setup (data and `.env` kept, still linked, `current` -> new version). Written in the checklist, no result recorded.
2. A signed Setup.exe and signed `unins000.exe`. No certificate exists.
3. Localized Windows (ACL by SID), contents of `install-last-error.txt`, M13 to M15.

No code change is planned: the upgrade section (stable AppId, service stop, data untouched) and the optional SignTool branch are already in `gateway.iss`. `CloseApplications` is deliberately not used: the only running process is the WinSW service, which `PrepareToInstall` stops explicitly, and Restart Manager would not know how to restart it.

## Upgrade procedure (what the installer does, in order)

1. Setup sees the service `UgostiteljskiPOS-Gateway` and runs pre-flight with `--upgrade` (own port 13100 is not an error).
2. `PrepareToInstall` stops the service. A failed stop aborts with the reason.
3. Files: `{app}` binaries replaced; the new `installs\<version>` is added next to the old one. `data\` and `.env` are never in `[Files]` and never deleted on upgrade.
4. `configure.js --upgrade`: merge `.env`, point `current` at the new version, reinstall service, start it, wait for `/live`.
5. Failure before step 4 completes: the previous service is restarted. Failure after the new version boots badly: boot guard repoints `current` to the old version and exits 75.

## Signing (no certificate yet)

State plainly: there is no code-signing certificate and none has been ordered. Until one exists, SmartScreen shows "Ipak pokreni" (README, "Signing").

When a certificate exists (an X.509 Authenticode certificate from a public CA, or an EV one for faster SmartScreen reputation; the vendor choice is the owner's):

1. Install `signtool.exe` (Windows SDK) on the build PC and put the certificate there (hardware token or cert store; the private key never enters the repo).
2. `set UGPOS_SIGN_COMMAND=signtool sign /fd sha256 /tr <timestamp-server-of-the-CA> /td sha256 /a $f` and run the normal build. `$f` is Inno's file placeholder.
3. Verify with `Get-AuthenticodeSignature` on Setup.exe and on the installed `unins000.exe`; both must report `Valid`. Record that as the result of checklist row M12.

## Test in Windows Sandbox

Sandbox starts clean each time, so an upgrade needs one session with two Setups:

1. Build Setup A (version 0.1.0) and Setup B (version 0.1.1: raise `version` in `apps/site-gateway/package.json`). Share the folder read-only.
2. In Sandbox, elevated: install A (`/VERYSILENT /SUPPRESSMSGBOXES /LOG`), check `/live`. Edit a harmless `.env` key and create a marker file under `data\`.
3. Install B over it. Expected: exit code 0, service `RUNNING`, `current` target `installs\0.1.1`, the edited `.env` key and the marker file still present, `installs\0.1.0` still there.
4. Run M16 (rollback marker) after this. Record results in the checklist.

## Done when

M10 has a recorded result and the README still says unsigned until M12 has one.
