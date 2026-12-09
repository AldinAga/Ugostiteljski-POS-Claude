# Gateway Setup.exe (Tok 1, deo B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One file, `UgostiteljskiPOS-Gateway-Setup.exe`. It checks the PC, unpacks a private Node runtime and the gateway, registers an auto-start Windows service that restarts after a crash, opens TCP 13100 on private networks only, opens the gateway's own linking page, and ends on the address, a printable A6 sticker and "Otvori Upravljanje lokalom".

**Architecture:**

- **Inno Setup 6** wizard (`apps/site-gateway/installer/gateway.iss`) does UI and file copying only. Every system change runs as one tested Node script with an honest exit code: `dist/installer/configure.js`, run by the bundled `node.exe`.
- **Pre-flight** is `dist/installer/preflight.js` (Node built-ins plus `components/lan-urls.js` only). It runs from `{tmp}` before anything is installed.
- **Service host** is WinSW 2.x (`{app}\service\UgostiteljskiPOS-Gateway.exe` + `.xml`). Start mode, account (LocalService) and restart-on-failure are set with `sc.exe`.
- **Layout.** Machine binaries in Program Files (admin-writable only). Everything the gateway or the updater writes lives in ProgramData:
  ```
  C:\Program Files\UgostiteljskiPOS Gateway\     ({app})
    node\node.exe   service\UgostiteljskiPOS-Gateway.{exe,xml}   uputstvo\stalna-adresa.html   unins000.exe
  C:\ProgramData\UgostiteljskiPOS\Gateway\       ({root}; ACL: SYSTEM F, Administrators F, LocalService M)
    .env   data\ (DATA_DIR: site-gateway.db, cloud-link.json with DPAPI credential, snapshots\)   logs\
    installs\<version>\ {dist, node_modules, package.json, web\pos, web\kds, installer-defaults.json}
    current -> installs\<version>   (junction; UPDATE_INSTALLS_ROOT = {root})
  ```
  This is the layout ADR-0021's `update-installer.ts` works on: `installs/{version}` plus the `current` junction (`update-installer.ts:67-117`). `defaultInstallsRoot` (`update-worker.ts:276`) is overridden via `UPDATE_INSTALLS_ROOT` (`config/index.ts:104`).
- **Wizard steps 5 and 6** reuse the gateway's existing page `GET /` (`admin-page.ts:582`, `setup-page.ts`) in an Edge `--app` window. Step 6 adds one new public route, `GET /nalepnica`: an A6 HTML sticker with a server-rendered QR.

**Spec:** `docs/superpowers/specs/2026-10-27-povezivanje-uredjaja-v2-design.md` — "Tok 1" steps 1-6; "Zaštita" 7 (restricted service account; firewall port 13100, private only); "Odluke vlasnika" 2 (Authenticode later; build has a signing hook). Correction: the spec's "same key as ADR-0021 updates" cannot be literal — Authenticode needs X.509, ADR-0021 uses Ed25519.

**Facts verified while planning (do not re-derive):**

- Gateway default port is **3100** (`config/index.ts:14`); 13100 is only the Docker mapping, so the installer writes `PORT=13100`.
- Self-restart after linking exits with code 0 (`main.ts:276,450` at planning time, now `:279,453`; `shutdown.ts:171`) — under a Windows service that looks like a clean stop. Task 1 fixes this.
- `scripts/{install-service,uninstall-service,service-control}.js` crash today (`require` in a `"type":"module"` package) and use a service name that differs from `main.ts:412` (now `:415`).

**Out of scope:** reworking the updater (`NodeWindowsServiceController`, `update-installer.ts:33-65`, uses the devDependency node-windows, dropped by `--prod` deploy, and would NET STOP its own host; ADR-0021's update zip lacks `node_modules` and `web`); MSI/WiX; real code signing (hook only); a QR on the step-5 page; moving Docker to Node 24; https under our domain (plan 2).

## Global Constraints

- **Serbian** for every user-facing text (wizard pages, check results, error lines, sticker). **English** code comments. Inno `AppPublisher=Ald1n`, `AppPublisherURL=https://ald1n.com`.
- **Never fake success.** Each check returns `ok | error | warn` with a one-sentence Serbian fix. Each `configure` step logs command, exit code and stderr to `{root}\logs\install.log`; on failure it writes one Serbian line to `{root}\logs\install-last-error.txt` and exits non-zero. Inno shows that line and the log path, never a green "Gotovo".
- **Fixed names, one constant each, in `src/installer/constants.ts`:** service `UgostiteljskiPOS-Gateway`; firewall rule `UgostiteljskiPOS Gateway (TCP 13100)`; port `13100`; LocalService SID `S-1-5-19`.
- **Firewall:** `dir=in action=allow protocol=TCP localport=13100 profile=private`. Nothing else.
- **Uninstall keeps data.** Service, firewall rule, `installs\` and `current` are removed. `{root}\data` and `.env` stay unless the user answers **Da** to a MsgBox defaulting to **Ne**. Silent uninstall always keeps data.
- **Junctions:** remove `current` as a link (`RemoveDir`) before any `DelTree` of `installs\`. Never recurse through it.
- **Node 24.x LTS win-x64** bundled, never installed system-wide. Pinned: **v24.22.3**, `node-v24.22.3-win-x64.zip`, SHA-256 `e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f`. better-sqlite3 12.11.1 gets the prebuilt binary for that exact Node. The build fails unless the **bundled** `node.exe` opens `:memory:`.
- **No new runtime dependency except `qrcode@1.5.4`** (the version admin-web pins, `apps/admin-web/package.json:26`).
- **`.env` writes are atomic** (temp + rename). A failed configure never truncates an existing `.env`. `CENTRAL_ADMIN_ALLOW_INSECURE` is never written (`config/index.ts:184-198`).

## Review Focus

1. Link by claim code → the gateway exits to reload identity; the service must be running again within 30 s (Task 1 exit code + `sc failure`).
2. Upgrade over an installed version: owner's `.env` values and `data\` survive, still linked, `current` → new version, and the port check does not fail because our own service holds 13100.
3. Network classified "Public" → pre-flight warns with the fix.
4. Uninstall + reinstall → still linked (DPAPI LocalMachine, `core/dpapi.ts:6`, opens again). A normal local user cannot read `data\cloud-link.json` — with LocalMachine scope the ACL is the real protection.
5. Build-machine Node ≠ bundled Node → the stage still carries a better-sqlite3 binary the bundled `node.exe` loads.

---

### Task 0: Toolchain and downloads

**Files:** Create `apps/site-gateway/installer/versions.json`, `apps/site-gateway/installer/SerbianLatin.isl`; Modify `apps/site-gateway/.gitignore` (add `installer/.cache/`, `installer/out/`).

**Produces:** `versions.json` = `{ node: {version, url, sha256}, winsw: {version, url, sha256}, isccMinVersion: "6.4" }`.

State at plan time: Inno Setup 6.7.4 installed at `C:\Program Files (x86)\Inno Setup 6\ISCC.exe`. Node zip already downloaded and hash-verified at `D:\Claude\Ugostiteljski POS\build-tools\downloads\node-v24.22.3-win-x64.zip`. The controller (not the implementer) downloads WinSW `WinSW.NET461.exe` v2.12.0 (unsigned upstream, no published digest; hash pinned at first download over TLS from the official release) and `SerbianLatin.isl` into `D:\Claude\Ugostiteljski POS\build-tools\downloads\` after owner approval.

- [ ] **Step 1:** `"C:\Program Files (x86)\Inno Setup 6\ISCC.exe" /?` runs.
- [ ] **Step 2:** Copy the Node zip and WinSW exe from `build-tools\downloads\` into `installer/.cache/`. Record SHA-256 values in `versions.json` (recompute; Node must match the pinned value above). Copy `SerbianLatin.isl` into `installer/` and commit it with `versions.json`.
- [ ] **Step 3: Commit** `Pin the installer toolchain: Node runtime, WinSW and the Serbian wizard text`.

### Task 1: Self-restart must look like a failure to the service host

**Files:** Modify `apps/site-gateway/src/core/shutdown.ts` (export `RESTART_EXIT_CODE = 75`), `apps/site-gateway/src/main.ts:276`, `:450` (now `:279`, `:453`) (`shutdown('cloud-link', RESTART_EXIT_CODE)`). Test: `apps/site-gateway/src/core/shutdown.test.ts`.

**Why:** Under WinSW, a child exiting 0 is reported to Windows as a clean stop, so recovery actions never fire and the box stays dead after linking. Docker's `restart: unless-stopped` restarts on any code, so Docker is unaffected.

- [ ] **Step 1: Failing test:** `cloud-link restart exits with RESTART_EXIT_CODE (non-zero), not 0` — `createShutdown` with an injected `exit` spy; call `shutdown('cloud-link', RESTART_EXIT_CODE)`; assert the spy got `75`.
- [ ] **Step 2:** `npx vitest run src/core/shutdown.test.ts` (from `apps/site-gateway`) → FAIL. Implement → PASS.
- [ ] **Step 3:** The `main.ts` wiring has no unit test; covered by manual item M6. Say so in the commit body.
- [ ] **Step 4: Commit** `Exit non-zero when the gateway restarts itself after linking, so the Windows service restarts it`.

### Task 2: Pre-flight checks

**Files:** Create `apps/site-gateway/src/installer/constants.ts`, `apps/site-gateway/src/installer/preflight.ts`. Test: `apps/site-gateway/src/installer/preflight.test.ts`.

**Consumes:** `lanUrls(interfaces, port)` (`components/lan-urls.ts:41`); the `statfsSync` pattern from `reconciliation-precondition-gate.ts:77`; cloud health at `${CLOUD_API_URL}/api/v1/health/live` (same route as `hard-lock.ts:111`).

**Imports allowed:** Node built-ins and `../components/lan-urls.js` only. Task 5 copies just these files plus `constants.js` into `{tmp}`.

**Produces:**

- `runPreflight(deps, opts): Promise<{ checks: Check[]; addresses: string[] }>`, `Check = { id: 'os'|'disk'|'network'|'profile'|'cloud'|'port'; level: 'ok'|'error'|'warn'; title: string; fix: string }`.
- CLI: `node preflight.js --cloud <url> --out <file> [--upgrade]` writes UTF-8 (BOM) lines `<level>\t<title>\t<fix>` and `addr\t<url>`, exits 0. A crash exits non-zero with the stack on stderr.

| id      | Passes when                                                                                       | On failure | Serbian fix line (approx.)                                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| os      | Windows, `PROCESSOR_ARCHITEW6432 \|\| PROCESSOR_ARCHITECTURE` is `AMD64`, `os.release()` major 10 | error      | "Gateway traži Windows 10 ili 11, 64-bitni."                                                                                                              |
| disk    | ≥ 2 GB free on the ProgramData drive                                                              | error      | "Oslobodite bar 2 GB na disku C:." (names the drive)                                                                                                      |
| network | `lanUrls(…, 13100)` not empty                                                                     | error      | "Priključite mrežni kabl ili se povežite na Wi-Fi lokala."                                                                                                |
| profile | PowerShell `Get-NetConnectionProfile` shows no `Public`                                           | warn       | "Mreža je označena kao javna; u Podešavanja → Mreža i internet izaberite Privatna mreža, inače kase ne mogu da se povežu."                                |
| cloud   | health 2xx within 5 s                                                                             | error      | names the HTTP status or "nema odgovora"; fix "Proverite internet vezu ovog računara."                                                                    |
| port    | `net.createServer().listen(13100,'0.0.0.0')` succeeds                                             | error      | `EADDRINUSE`: "Port 13100 koristi drugi program; zatvorite ga ili nas pozovite." `EACCES`: "Port 13100 je rezervisan u Windows-u (često Hyper-V/Docker)." |

With `--upgrade`, `EADDRINUSE` is `ok` with the note "koristi ga postojeći gateway; biće zamenjen".

- [ ] **Step 1: Failing tests** (deps injected except the last): `os: error on 32-bit Windows with the Serbian fix sentence`; `os: ok on Windows 10 x64 build 19045`; `disk: error below 2 GB and names the drive letter`; `network: error when only loopback and 169.254 interfaces exist`; `profile: Public is a warn, not an error`; `cloud: error names HTTP 503`; `cloud: error says nema odgovora on timeout`; `port: EADDRINUSE is an error without --upgrade and ok with it`; `port: EACCES reports the reserved-port sentence`; `addresses come from lanUrls with port 13100`; `cli writes tab-separated UTF-8 lines with a BOM`; `real probe: a server already listening on an ephemeral port makes the port check report busy` (real `net`; port is a parameter).
- [ ] **Step 2:** Run → FAIL. Implement → PASS. `npx tsc --noEmit`.
- [ ] **Step 3: Commit** `Add the installer's pre-flight checks with an honest reason for each failure`.

### Task 3: Configure and uninstall steps (the only code that changes the system)

**Files:** Create `apps/site-gateway/src/installer/configure.ts`. Test: `apps/site-gateway/src/installer/configure.test.ts`. Modify `apps/site-gateway/src/update/update-installer.ts:109` (export `pointCurrentAt`; no behaviour change).

**Produces:**

- `mergeEnv(existingText, defaults, paths): string`. **Always set:** `NODE_ENV=production`, `PORT=13100`, `HOST=0.0.0.0`, `DATA_DIR={root}\data`, `POS_WEB_DIST={root}\current\web\pos`, `KDS_WEB_DIST={root}\current\web\kds`, `UPDATE_INSTALLS_ROOT={root}`, `UPDATE_CURRENT_VERSION=<version>`. **Set only if absent:** `CLOUD_API_URL`, `CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_ROOT_KEYSET` (base64, one line), `EMPLOYEE_ASSERTION_PUBLIC_KEY`, `UPDATE_TRUSTED_PUBLIC_KEY`, `LOG_LEVEL=info`. All other lines kept verbatim. Throws if `defaults` contains `CENTRAL_ADMIN_ALLOW_INSECURE`. (`.env` because env-schema reads it from the working directory, `config/index.ts:202`.)
- `renderWinswXml({ app, root }): string` — `<id>`, `<name>`, `<description>`; `<executable>{app}\node\node.exe</executable>`; `<arguments>"{root}\current\dist\main.js"</arguments>`; `<workingdirectory>{root}</workingdirectory>`; `<logpath>{root}\logs</logpath>` with `<log mode="roll-by-size">`; `<stoptimeout>20 sec</stoptimeout>`; XML-escaped.
- `installSteps({app, root, upgrade}): Step[]`, `uninstallSteps(...)`; `Step = { label: string /* Serbian */, file: string, args: string[], okExitCodes: number[] }`.
- `runSteps(steps, exec, log)`: stops at the first failure, returns its label + stderr.
- CLI `node configure.js --app <app> --root <root> --version <v> [--upgrade]`: (1) create `data\`, `logs\`; (2) atomically merge-write `.env`; (3) `pointCurrentAt`; (4) write WinSW XML; (5) run steps; (6) wait up to 60 s for `http://127.0.0.1:13100/live` (`api/health.ts:47`). `node configure.js --uninstall --app <app> --root <root>`.

**Install steps, exact argv:**

1. If upgrading: `<svc>.exe stop` (ok on 0 or "not started"), then `<svc>.exe uninstall`.
2. `<svc>.exe install`.
3. `sc.exe config UgostiteljskiPOS-Gateway start= auto obj= "NT AUTHORITY\LocalService" password= ""`.
4. `sc.exe failure UgostiteljskiPOS-Gateway reset= 86400 actions= restart/5000/restart/10000/restart/60000`.
5. `sc.exe failureflag UgostiteljskiPOS-Gateway 1`.
6. `netsh advfirewall firewall delete rule name="UgostiteljskiPOS Gateway (TCP 13100)"` (ok on 0 or 1).
7. `netsh advfirewall firewall add rule name="UgostiteljskiPOS Gateway (TCP 13100)" dir=in action=allow protocol=TCP localport=13100 profile=private`.
8. `icacls "<root>" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-19:(OI)(CI)M`.
9. `<svc>.exe start`.

**Uninstall steps:** `stop` → `uninstall` → firewall `delete rule`.

- [ ] **Step 1: Failing tests:** `mergeEnv on an empty file writes every installer-owned key with PORT=13100`; `mergeEnv keeps the owner's CLOUD_API_URL and unknown lines on upgrade but refreshes UPDATE_CURRENT_VERSION`; `mergeEnv writes the root keyset as one base64 line`; `mergeEnv throws when defaults carry CENTRAL_ADMIN_ALLOW_INSECURE`; `renderWinswXml escapes a path with spaces and & and points at current\dist\main.js`; `installSteps: firewall rule is exactly TCP 13100, private profile, inbound`; `installSteps: service runs as NT AUTHORITY\LocalService with auto start and three restart actions`; `installSteps: upgrade stops and uninstalls the old service first`; `uninstallSteps delete the rule by the same name`; `runSteps stops at the first failing step and returns its Serbian label and stderr`; `env write failure leaves the existing .env byte-identical` (real temp dir; inject a throwing rename); `points current at installs/<version> as a junction` (real temp dir).
- [ ] **Step 2:** Run → FAIL. Implement → PASS. `npx vitest run src/update` still PASS after the export.
- [ ] **Step 3: Commit** `Add the installer's configure step: service, firewall, ACL and .env, each failure reported`.

### Task 4: A6 sticker route

**Files:** Create `apps/site-gateway/src/api/sticker-page.ts`. Test: `apps/site-gateway/src/api/sticker-page.test.ts`. Modify `apps/site-gateway/src/core/device-auth.ts:264-306` (add `'GET /nalepnica'`, `'GET /nalepnica.js'` with a justification comment); `apps/site-gateway/src/main.ts` (register next to `registerAdminPage`, ~`:267`, with `currentLanUrls` from `:350`); `apps/site-gateway/package.json` (`qrcode: 1.5.4`, devDep `@types/qrcode: 1.5.5`); `apps/site-gateway/src/api/inbound-auth.test.ts` (case near `:467`).

**Produces:** `registerStickerPage(gateway, { lanUrls: () => string[]; hostname: () => string })`.

- `GET /nalepnica`: HTML with `@page { size: A6; margin: 6mm }` and the `GATEWAY_TOKENS_CSS` palette (`setup-page.ts`). Heading "Kasa i kuhinja: otvorite ovu adresu", the first LAN URL + `/` large, inline SVG QR from `QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M' })`, hostname, button "Odštampaj". With no addresses: 200 with "Gateway trenutno ne vidi nijednu mrežnu adresu; priključite mrežu i osvežite stranu." and no QR. **Never** includes the claim code or anything from `cloud-link.json`.
- `GET /nalepnica.js`: same-origin script wiring the button to `window.print()` (CSP `script-src 'self'`, see `setup-page.ts:15`).

- [ ] **Step 1: Failing tests:** `sticker shows the first LAN address and an inline svg QR`; `sticker sets an A6 page size`; `sticker without addresses says so and has no svg`; `sticker never contains a stored claim code` (seed `readClaimCode`'s storage); in `inbound-auth.test.ts`: `serves the A6 sticker and its script without a credential`.
- [ ] **Step 2:** `pnpm install` (lockfile gets `qrcode` for site-gateway). Run → FAIL. Implement → PASS. Lint and `tsc --noEmit`.
- [ ] **Step 3: Commit** `Serve a printable A6 sticker with the gateway address and QR`.

### Task 5: Stage the payload and build the installer

**Files:** Create `apps/site-gateway/installer/build.mjs`. Test: `apps/site-gateway/installer/build.test.mjs` (confirm vitest's include picks it up; adjust config if not). Modify `apps/site-gateway/package.json` (`"installer:build": "node installer/build.mjs"`).

**Consumes:** `versions.json` and `.cache/` (Task 0). **No download in the build:** a missing or mismatched file fails with expected vs actual SHA-256 and "vidi Task 0 / README". Env inputs: required `UGPOS_CLOUD_API_URL`, `UGPOS_ADMIN_WEB_URL`; optional `UGPOS_CENTRAL_ADMIN_URL`, `UGPOS_CENTRAL_ADMIN_ROOT_KEYSET`, `UGPOS_EMPLOYEE_ASSERTION_PUBLIC_KEY`, `UGPOS_UPDATE_TRUSTED_PUBLIC_KEY`, `UGPOS_SIGN_COMMAND`. Missing optional values are printed in a summary ("bez ključa Centralnog admina gateway radi zaključan"). The build needs the NAS Verdaccio token in `~/.npmrc` for `@platform/*`.

**Produces:** `installer/out/stage/{app, node, service, preflight}` and `installer/out/UgostiteljskiPOS-Gateway-Setup.exe`.

**Steps of `build.mjs`** (mirrors `infrastructure/docker/Dockerfile.site-gateway`):

1. `pnpm --filter "@ugostiteljski-pos/site-gateway..." run build`.
2. `pnpm --filter @ugostiteljski-pos/site-gateway --prod --config.node-linker=hoisted deploy out/stage/app` (like Dockerfile:77, hoisted so no junctions reach Inno).
3. In `app/node_modules/better-sqlite3`: `node ../prebuild-install/bin.js --runtime node --target <versions.node.version> --arch x64 --platform win32`.
4. Copy `src/database/schema.sql` → `app/dist/database/schema.sql` (Dockerfile:109).
5. `VITE_SERVED_BY_GATEWAY=1 pnpm --filter "@pos/pos-web..." --filter "@pos/kds-web..." run build` (Dockerfile:83-90); copy dists to `app/web/pos`, `app/web/kds`.
6. Extract `node.exe` + LICENSE to `stage/node`; copy WinSW to `stage/service/UgostiteljskiPOS-Gateway.exe`.
7. Write `stage/preflight/{package.json {"type":"module"}, installer/preflight.js, installer/constants.js, components/lan-urls.js}` and `app/installer-defaults.json`.
8. `verifyStage`, then smoke: `stage\node\node.exe -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"` with cwd `app`. Any failure → exit 1.
9. `ISCC` with `isccArgs(...)`.

> **Superseded by `build.mjs` (2026-12).** Step 2 (`pnpm deploy`) no longer matches the code. The build installs into a scratch workspace (`installer/out/ws`) with a hoisted, frozen-lockfile production install, then copies only the production closure of `node_modules` into the stage (`copyProductionClosure`). The step list above is kept as written at planning time.

**Pure, tested exports:** `readInputs(env)`, `verifyStage(dir): string[]`, `isccArgs({ version, cloudApiUrl, adminWebUrl, stageDir, signCommand? })`, `sha256File(path)`.

- [ ] **Step 1: Failing tests:** `readInputs refuses to build without UGPOS_CLOUD_API_URL or UGPOS_ADMIN_WEB_URL`; `readInputs base64-encodes the root keyset and never emits CENTRAL_ADMIN_ALLOW_INSECURE`; `verifyStage names every missing required file` (`dist/main.js`, `dist/database/schema.sql`, `dist/installer/configure.js`, `node_modules/better-sqlite3/build/Release/better_sqlite3.node`, `web/pos/index.html`, `web/kds/index.html`, `../node/node.exe`, `../service/UgostiteljskiPOS-Gateway.exe`, `../preflight/installer/preflight.js`); `verifyStage rejects a junction or symlink under node_modules`; `isccArgs is unsigned by default`; `isccArgs adds /Sugpos=<cmd> and /DSignToolName=ugpos only with UGPOS_SIGN_COMMAND`; `cached Node zip with a wrong hash fails with expected and actual hashes`.
- [ ] **Step 2:** Run → FAIL. Implement → PASS.
- [ ] **Step 3:** Real build with staging inputs (confirm the real NAS cloud port in `infrastructure/nas/README.md`). Smoke prints no error; the `.exe` exists. Needs network + Verdaccio, so not a CI test.
- [ ] **Step 4: Commit** `Stage the gateway payload with its own Node runtime and build the Setup.exe`.

### Task 6: The Inno Setup wizard

**Files:** Create `apps/site-gateway/installer/gateway.iss`, `apps/site-gateway/installer/stalna-adresa.html` (static, offline, ~10 lines on DHCP reservation).

**Consumes:** stage (Task 5), `preflight.js` line format (Task 2), `configure.js` CLI + exit codes (Task 3), `GET /`, `GET /api/setup-status` (`cloud-link-routes.ts:110-132`), `GET /nalepnica`.

**[Setup]:** `AppId={{<fixed GUID>}`, `AppName=Ugostiteljski POS Gateway`, `AppVersion={#AppVersion}`, `AppPublisher=Ald1n`, `AppPublisherURL=https://ald1n.com`; `DefaultDirName={autopf}\UgostiteljskiPOS Gateway`, `DisableDirPage=yes`; `PrivilegesRequired=admin`, `ArchitecturesAllowed=x64compatible`, `ArchitecturesInstallIn64BitMode=x64compatible`, `MinVersion=10.0`; `OutputBaseFilename=UgostiteljskiPOS-Gateway-Setup`, `SetupLogging=yes`; `[Languages] sr: SerbianLatin.isl`.

**Signing hook:**

```
#ifdef SignToolName
SignTool={#SignToolName}
SignedUninstaller=yes
#endif
```

**[Files]:** `stage\node\*` → `{app}\node`; `stage\service\*` → `{app}\service`; `stalna-adresa.html` → `{app}\uputstvo`; `stage\app\*` → `{commonappdata}\UgostiteljskiPOS\Gateway\installs\{#AppVersion}` (recursesubdirs); `stage\preflight\*` and `node.exe` again with `Flags: dontcopy` for `ExtractTemporaryFile(s)`.

**Pages (spec steps):**

1. **Dobrodošli:** `[Messages] WelcomeLabel2` = "Ovaj računar postaje lokalni server vašeg lokala. Kase i kuhinja rade preko njega i kad nestane interneta."
2. **Provera računara** (custom page after `wpWelcome`): extract `node.exe` + preflight to `{tmp}`; `Exec` with `--cloud {#CloudApiUrl} --out {tmp}\preflight.txt`, plus `--upgrade` when `sc query UgostiteljskiPOS-Gateway` returns 0; read with `LoadStringsFromUTF8File`; show "✓ / ✗ / !" + title + fix per line, and "Proveri ponovo" reruns. `NextButtonClick` blocks while any `error` remains. Non-zero exit or missing file shows "Provera nije mogla da se pokrene (kod N)" — never all green.
3. **Instalacija:** `PrepareToInstall`: if the service exists, `Exec` `{app}\service\UgostiteljskiPOS-Gateway.exe stop`; on failure return the error text (aborts honestly). `CurStepChanged(ssPostInstall)`: `Exec` `{app}\node\node.exe {root}\installs\{#AppVersion}\dist\installer\configure.js …`; non-zero → `ConfigureFailed := True`, MsgBox with `install-last-error.txt` text, later pages say it failed and where the log is.
4. **Stalna adresa** (custom, after `wpInfoAfter`): `addr` lines from pre-flight and "Ruter treba da 'rezerviše' ovu adresu za ovaj računar."; "Pokaži mi kako" → `ShellExec` `{app}\uputstvo\stalna-adresa.html`; always skippable.
5. **Poveži sa lokalom:** on show `ShellExec('', 'msedge', '--app=http://127.0.0.1:13100/')`, falling back to the default browser; text "Na računaru ili telefonu otvorite Upravljanje lokalom → Povezivanje restorana → Dodaj gateway i upišite kod iz prozora gateway-a."; "Proveri vezu" → WinHttp `GET /api/setup-status` → "Povezan sa: <restaurant> — <location>" or "Još nije povezan — možete i kasnije na <adresa>" (`// shortcut: substring match on setup-status JSON; upgrade to a parser if the page grows`); skipped when `ConfigureFailed`.
6. **Gotovo** (`wpFinished`): the address and two `TNewButton`s: "Odštampaj nalepnicu" → Edge `--app=http://127.0.0.1:13100/nalepnica`; "Otvori Upravljanje lokalom" → `{#AdminWebUrl}/locations/connect` (`apps/admin-web/app/(dashboard)/locations/connect/page.tsx`).

**Uninstall:** `CurUninstallStepChanged(usUninstall)`: MsgBox (`MB_DEFBUTTON2`; skipped when silent = keep data) "Obrisati i podatke lokala (baza, veza sa oblakom)? Ovo se ne može poništiti."; `Exec` `configure.js --uninstall`, non-zero → MsgBox with the reason. `usPostUninstall`: `RemoveDir({root}\current)`, `DelTree({root}\installs)`, `DelTree({root})` only on Da.

- [ ] **Step 1:** Write `gateway.iss` and `stalna-adresa.html`. `installer:build` → ISCC compiles with 0 errors (the only automated check of the `.iss`; behaviour is on the manual list).
- [ ] **Step 2: Commit** `Add the gateway installer wizard: checks, service, address, link, sticker`.

### Task 7: Docs, removal of the broken scripts

**Files:** Modify `apps/site-gateway/README.md` ("Run as OS Service (Windows)" ~`:177-189` → "Instalacioni program (Windows)": build inputs, Task 0 cache, signing hook, "Ipak pokreni" note while unsigned, the manual checklist). Modify `docs/architecture/deployment-topology.md` (one paragraph on the layout). Delete `apps/site-gateway/scripts/{install-service,uninstall-service,service-control}.js` and the `service:*` scripts in `package.json` (they crash with "require is not defined" and would register a second, differently named service).

- [ ] **Step 1:** Docs. From `apps/site-gateway`: `npx vitest run && npx eslint src && npx tsc --noEmit` → PASS.
- [ ] **Step 2: Commit** `Document the gateway installer and remove the broken node-windows scripts`.

**Manual owner checklist** (clean Windows 10 and 11 x64 VM, real elevated install; none automated):

| #   | Action                                                                                  | Expected                                                                                        |
| --- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| M1  | Run the unsigned Setup                                                                  | SmartScreen asks "Ipak pokreni"                                                                 |
| M2  | Pre-flight with the cable out                                                           | network and cloud ✗ with a sentence; replug → "Proveri ponovo" turns green                      |
| M2  | Port 13100 held by `node -e "require('net').createServer().listen(13100)"`              | port ✗                                                                                          |
| M2  | Network set to Public                                                                   | profile warns                                                                                   |
| M3  | `sc qc UgostiteljskiPOS-Gateway`                                                        | `AUTO_START`, `NT AUTHORITY\LocalService`                                                       |
| M3  | `sc qfailure UgostiteljskiPOS-Gateway`                                                  | 3 × RESTART                                                                                     |
| M3  | `Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)"` + port filter | TCP 13100, Private, Inbound                                                                     |
| M4  | `where node` in a new cmd                                                               | not found (unless Node was already installed)                                                   |
| M5  | End `node.exe` in Task Manager                                                          | `/live` answers again within 15 s                                                               |
| M6  | Link with the claim code in the Edge window                                             | window turns green by itself; service running again within 30 s; "Proveri vezu" shows the names |
| M7  | Reboot, do not log in                                                                   | a tablet opens `http://<ip>:13100/` and sees the chooser                                        |
| M8  | Print the sticker                                                                       | one A6 page; phone scan opens the address                                                       |
| M9  | Standard user: `type C:\ProgramData\UgostiteljskiPOS\Gateway\data\cloud-link.json`      | Access denied                                                                                   |
| M10 | Install a newer Setup over this one                                                     | `.env` kept, still linked, `current` → new version                                              |
| M11 | Uninstall, answer Ne                                                                    | `sc query` → 1060, firewall rule gone, `data\` present; reinstall → still linked                |
| M11 | Uninstall, answer Da                                                                    | `{root}` gone                                                                                   |
| M12 | Later, with a certificate: build with `UGPOS_SIGN_COMMAND`                              | `Get-AuthenticodeSignature` Valid on Setup and `unins000.exe`                                   |

---

## Known gaps recorded, not fixed here

- **The updater cannot restart this service.** `NodeWindowsServiceController` (`update-installer.ts:33`) imports devDependency `node-windows` (dropped by `--prod`), expects node-windows' helper folder, names the service `ugostiteljski-pos-site-gateway` (`main.ts:412`, now `:415`), would NET STOP its own process, and LocalService cannot control services. Follow-up: after a version swap, exit with `RESTART_EXIT_CODE` and let Windows recovery restart it.
- ADR-0021's update zip (`dist/` + `package.json` + manifest) lacks `node_modules` and `web/`, so it cannot fill `installs\<version>` alone.
- `infrastructure/docker/Dockerfile.site-gateway:21,93` still use Node 20 (EOL).

## Decisions taken (controller, 2026-11-23)

- Node 24.22.3 LTS bundled (Node 20 is EOL). Edge `--app` window for step 5 (no WebView2 download). LocalService account per spec. Broken node-windows scripts deleted. No QR on the step-5 page. Build inputs for now: staging values; production values come from the owner before a production build.
