# Site Gateway

Local gateway service for the Ugostiteljski POS system. Runs as a background OS service and handles local data synchronization, real-time updates, and offline-first operations. This is Phase 0 (skeleton).

## Architecture

- **Runtime**: Fastify 5 (lightweight, high-performance Node.js framework)
- **Database**: SQLite with WAL mode for concurrent access (better-sqlite3)
- **Real-time**: WebSocket server (`@fastify/websocket`) for live updates
- **Reliability**: Outbox/Inbox pattern for dependable message delivery
- **Correlation ID**: Every request gets a traceable correlation ID

## Directory Structure

```
src/
├── main.ts               # Service bootstrap
├── config/               # Typed config + env vars
├── core/                 # Gateway factory, logger
├── database/             # SQLite connection, schema, migrations
├── api/                  # REST routes, WebSocket, health endpoints
└── components/           # Outbox worker, inbox processor, device identity
installer/                # Windows Setup.exe: Inno Setup wizard, build script, pinned toolchain
```

## Quick Start

```bash
npm install
npm run dev           # development with hot reload (tsx watch)
```

## Production Build & Run

```bash
npm run build
npm start             # node dist/boot.js
```

## Configuration

Environment variables (all optional; sensible defaults provided):

| Variable       | Default               | Description                            |
| -------------- | --------------------- | -------------------------------------- |
| `PORT`         | 3100                  | HTTP server port                       |
| `HOST`         | 0.0.0.0               | HTTP server host                       |
| `NODE_ENV`     | development           | development / production / test        |
| `LOG_LEVEL`    | info (debug in dev)   | Logging level                          |
| `DATA_DIR`     | platform-specific     | Data storage directory (DB lives here) |
| `CORS_ORIGINS` | http://localhost:3000 | Comma-separated allowed origins        |

On Windows the data directory defaults to `%LOCALAPPDATA%\ugostiteljski-pos\site-gateway`. Override with `DATA_DIR` for full control.

## Install: give the gateway a fixed LAN address

Reserve the gateway's address in the router (a DHCP reservation for its MAC
address). Tills and kitchen screens live on the gateway's LAN origin
(`http://<gateway>:3100/kasa/`, `/kuhinja/`; port 3100 in development, 13100
when installed by Setup.exe), and the browser keeps their
credential per origin, so a new address means an empty browser storage.

When the address changes anyway, devices paired with a cloud code (the
8-character code from Upravljanje lokalom) recover on their own: the start page
`/uredjaj` learns the new address from the cloud and opens the app there with
`#preuzmi=<locator token>`, and the app adopts itself
(`POST /api/pairing/adopt`, which rotates its credential). Devices added with a
6-digit code from a paired till never received a locator token and cannot
adopt: after an address change they ask for a new code.

## Connecting to the cloud

No env editing is needed to link a new gateway. In admin-web open **Povezivanje
restorana**, pick the location, enter the gateway's address once and click
**Otvori gateway — kod je već upisan**: the gateway's own page
(`http://<gateway>:3100/admin`) opens with the code in its "Veza sa oblakom"
card (passed in the URL fragment, which never reaches the server). Enter
`GATEWAY_ADMIN_TOKEN` and click **Poveži sa oblakom**. The gateway redeems the
code, stores its identity in `${DATA_DIR}/cloud-link.json` (mode 0600) and
restarts; its supervisor (Docker `restart: unless-stopped` or the Windows
service) brings it back linked. If the page cannot be opened from the admin
computer, the code can be typed in by hand.

The stored identity (`DEVICE_ID`/`DEVICE_CREDENTIAL`/`SITE_ID`/`TENANT_ID`/
`LOCATION_ID`) is applied as a whole and replaces one set by hand in the
environment: a gateway paired the old way shows "Povezan ručno" and can still be
linked through the wizard. `CLOUD_API_URL` and `EMPLOYEE_ASSERTION_PUBLIC_KEY`
from the environment are kept. The linking route is exempt from hard lock, since linking
is how a locked gateway obtains a licence. To re-link, stop the gateway, delete
`cloud-link.json`, revoke the old device in the cloud, and run the wizard again.

## Licence (Centralni admin installation)

The gateway is an on-prem installation of Centralni admin. When a gateway pairing
code is redeemed, cloud-api asks Centralni admin for an installation and returns
its activation code (valid 72 h) with the device identity. The gateway then
generates its own Ed25519 key pair, calls `POST {CENTRAL_ADMIN_URL}/v1/installations/activate`
with the code and its public key, and stores what comes back:

- `site-gateway.db`, table `installation_licence`: installation id, the signed
  licence, the trusted key set and the verifier memory (all public, self-authenticating);
- `${DATA_DIR}/installation-key.json` (mode 0600): the installation private key
  and an activation code still waiting to be used. Never in the database, so never
  in a snapshot. Back it up only to somewhere as private as the box itself; losing
  it means the installation must be revoked and the gateway paired again.

The licence is verified offline with `@platform/licensing` on every evaluation,
so a gateway with no internet keeps running on it until `grace_until`, then
hard-locks. Refresh is through signed requests: a heartbeat every 5 minutes
(records the server's time, which anchors clock-rollback detection) and
`GET /v1/license` (with `If-None-Match`) when the heartbeat reports a newer
revision or at least hourly. New signing keys are picked up by walking
`GET /v1/keys?since=`. Requests are signed over the exact path the server sees:
a reverse proxy in front of Centralni admin must not strip or add a path prefix.

**Configuration.** `CENTRAL_ADMIN_URL` and `CENTRAL_ADMIN_ROOT_KEYSET`.
`CENTRAL_ADMIN_URL` must be `https://` (plain `http://` only to localhost);
`CENTRAL_ADMIN_ALLOW_INSECURE=1` permits plain http to a LAN host and exists for
**staging only** (the NAS staging parent, `http://192.168.1.199:4100`) — never set
it on a restaurant's gateway. With an insecure URL and no flag the gateway logs
an error and runs without a parent (stored licence only, or hard-locked). A
heartbeat `serverTime` more than 24 h ahead of the local clock and the newest
licence is ignored with a warning, so one bad value cannot lock the till. The root
key set is pinned at install time: take the output of `curl -s {CENTRAL_ADMIN_URL}/v1/keys`
over TLS (or from the operator's handover sheet) and put it, as JSON or base64 of
it, in `CENTRAL_ADMIN_ROOT_KEYSET`. A signed set is checked against its own keys at
startup (its signer must be one of them, and the signature, key ids, dates and public
keys must hold), so a truncated paste fails loudly with `root_keyset_invalid` and a
message naming `CENTRAL_ADMIN_ROOT_KEYSET`. A set issued more than 24 h in the future is
refused, and the pin's `issued_at` is logged at start. That check uses the gateway's own
clock, once at start: a gateway whose clock is far behind (a dead battery that resets it to
an old date) refuses a valid, freshly issued pin with `root_keyset_invalid`. Set the clock
and restart; the gateway fails closed and never accepts the pin by mistake.

A pin that holds one of the platform kit's published licence test keys (their private halves are public,
so anyone could sign a licence for them) is refused everywhere it can be set: the installer build stops with
an error naming `UGPOS_CENTRAL_ADMIN_ROOT_KEYSET`, in a staging build as well, and a gateway with NODE_ENV or
APP_ENV `production` (or `FISCAL_PRODUCTION=1`) refuses to start with it, naming `CENTRAL_ADMIN_ROOT_KEYSET`.
A pin the gateway cannot read is not a start-up error: it stays running and locked with `root_keyset_invalid`.

A production build for `https://admin.ald1n.com` that gets no `UGPOS_CENTRAL_ADMIN_ROOT_KEYSET` pins the
first production root (`installer/production-root-keyset.json`, the public output of `GET /v1/keys`). A
pin passed explicitly wins, a production build for any other address must bring its own (the build stops
without one), and a staging build never gets this one and only warns. A pin
that is not a key set with at least one key (`{}`, `null`, `[]`) stops every build.

The pin is its own root of trust. The signature proves the paste is intact, not that it is
authentic: whoever writes the pin decides which licences this gateway accepts. The operator
therefore checks the fingerprint (the `issued_at` and key ids from the start log) against
Centralni admin through another channel, never against the same copy. Always take the pin
fresh from `GET /v1/keys`: an older signed set brings back a key that has since been removed. Without it nothing can be verified and
the gateway stays hard-locked; an activation code received meanwhile is kept and
used once the key set is configured and the gateway restarted.

**Hard-lock reasons** (`reasonCode`, Serbian `reason` shown on the till):
`ENTITLEMENT_MISSING` / `ENTITLEMENT_MISSING_OFFLINE` (not activated, or no
verifiable licence), `ENTITLEMENT_EXPIRED`, `ENTITLEMENT_SUSPENDED`,
`CLOCK_TAMPER_SUSPECTED` (clock set back behind trusted server time),
`INSTALLATION_REVOKED` (the installation was revoked in Centralni admin; permanent
for this installation, the gateway must be paired again as a new one). In every
locked state the allow-list (`ENTITLEMENT_HARD_LOCK_ACTIONS`) keeps working.

The `403 installation_revoked` answer is not signed, so one of them is not trusted: a
mis-set `CENTRAL_ADMIN_URL` (a parent that does not know this installation) would lock
the till for good. The gateway locks only after **3 such answers in a row spread over
more than 1 hour** (heartbeats run every 5 minutes, so a really revoked installation
locks about an hour after the first answer). Centralni admin (Admin Panel, `apps/admin-api`)
puts `POST /v1/heartbeat` and `GET /v1/license` behind one guard, `InstallationAuthGuard`
(`installation-api.controller.ts`), so a revoked installation gets the same `403 installation_revoked`
on both, and the two calls add to one count, in whatever order they run. The other `/v1` routes the
gateway uses are not behind it: `POST /v1/installations/activate` (single-use code, throttled per IP)
and `GET /v1/keys` (only a per-address throttle, 60 requests a minute by default, then
`429 rate_limited`) carry no installation signature. A failed key fetch (a 429 included) is caught where the keys are walked, logged as a warning
and retried with the next hourly sync, so it never touches the count, and a successful one does not reset it. Any other answer from the parent that carries a refusal code (a 401, a 429 whose
JSON body has a string `code`), a 304 or a normal 200 resets the count. A 429 or any other 4xx without a
string `code`, and every 5xx or network error, is "parent unavailable": it neither adds to nor resets
the count. A pause of more than 45 minutes (`REVOCATION_MAX_GAP_MS`, nine
heartbeats) between two revoked answers ends the streak, so a false answer, a long outage and two more false
answers do not add up. The count (first answer, latest answer and number) is stored in the database (`local_config`, key
`licence_revocation_verdicts`, which `PUT /api/config/:key` refuses), so restarts do not reset it; a
database error never unlocks or crashes, the count then goes on in memory. Until then the till works and
the last refresh error says the installation is reported as revoked and to check the
address. The protocol has no signed revocation yet; if Centralni admin gets one, the
gateway could lock at once on a verified one. The "3 in a row" count is implied by the other two
rules (a streak of two answers spans at most 45 minutes, never more than an hour), so
`REVOCATION_CONFIRM_COUNT` is a safety net and the gap and span rules decide.

**A lock caused by a wrong `CENTRAL_ADMIN_URL` does not lift itself.** If the address points at a
parent that keeps answering `installation_revoked` for this installation, the till locks after
about an hour. The lock is a permanent mark (`revoked_at` in `installation_licence`, set once by
`markRevoked`): from then on the gateway no longer sends heartbeats or licence requests, so
correcting `CENTRAL_ADMIN_URL` (and `CENTRAL_ADMIN_ROOT_KEYSET`, if that was wrong too) and
restarting is necessary but does not unlock anything. The only thing that clears the mark is a new
activation (`saveActivation` writes `revoked_at = NULL`): the gateway must be paired again, as a
new installation with a new key pair, through the cloud-link wizard (the re-link steps above); the
old installation record at the parent is not reused. Until then the till shows
`INSTALLATION_REVOKED`: "Ova instalacija je opozvana u Centralnom adminu. Kasa može samo da
zatvori otvorene račune i odštampa račun; obratite se podršci." and only the allow-list works
(closing a bill, printing the receipt, login, status). The linking route stays open in this
state, which is how the operator gets out. Before the lock, the warning in the last refresh
error ("check that `CENTRAL_ADMIN_URL` is correct") is the chance to fix the address without
re-pairing: a correct answer from the right parent resets the count.

**`lockedAt`** (in the hard-lock state, stored in `local_config` as `hard_lock_locked_at`)
is a lower bound that errs towards refusing: the last moment the till was known to be
unlocked, as an ISO time with `T` and `Z`. The lock is evaluated only when something asks,
so a timer in `main.ts` evaluates it every 30 s and, while unlocked, stores the moment (floored
to the second, written at most every 30 s) in `hard_lock_last_unlocked_at`. When a lock is
seen, `lockedAt` is that value, claimed once and deleted on unlock. The real lock began at or
after it, by at most 30 s plus any time the gateway was down; a bill created inside that
window is refused while locked, which is the safe side. For a plain licence expiry, whichever
is earlier of that value and `grace_until` is used, only under an `active`, `trial` or
`past_due` subscription (a suspended, cancelled, absent or unknown status locks at a time the
licence does not state), and `grace_until` alone dates such a lock when no last-unlocked time
exists. A database with no stored last-unlocked time (a fresh install) gives no `lockedAt`:
a consumer must read a missing `lockedAt` while locked as "unknown" and refuse.

A single jump of the wall clock, of any size, cannot push the stored last-unlocked time more
than a minute ahead of the real elapsed time: the gateway keeps one anchor (wall time and its
own monotonic time) and moves it only while the wall clock is within a minute of anchor plus
elapsed monotonic time. A larger jump leaves the anchor where it was, so every later tick
stays one minute ahead of the real elapsed time, not one more minute per tick. Repeated steps
that are each within a minute do move the anchor, so a clock nudged forward by almost a minute
on every tick drifts the value ahead by that much per tick; only a jump is capped, not a
slow creep.

The anchor is per process, with two consequences. A clock set forward while the gateway is
down is not caught on the next start, because the first value after a start is the trusted
clock. And a step forward of more than a minute that is legitimate (the clock corrected after
booting with a wrong time, set by hand) cannot be told from a jump while offline, so the
value stays behind the real time until the process restarts: `lockedAt` is then earlier than
the real lock, which is the safe side, and so is a monotonic clock that lags the wall clock (a
machine that slept). Seeding the anchor from the stored time at start was considered and
rejected: after any downtime it would hold the value behind for the whole run.

Known limit: a wall clock set backwards. `lockedAt` is dated by the trusted clock, while
`local_orders.created_at` is the SQLite local clock, so after a rollback a bill can carry a
`created_at` earlier than its real time. The gateway locks on a suspected rollback
(`CLOCK_TAMPER_SUSPECTED`) but the two clocks are not reconciled; nothing consumes `lockedAt`
yet, so the consumer that adopts it must decide how much to trust `created_at`.

Both rows are refused by `PUT /api/config/:key`. A stored value that is not a strict ISO time,
is before 2020 or lies more than a minute ahead of the trusted clock is ignored (logged once);
a `hard_lock_locked_at` older than the last unlocked time belongs to an earlier lock and is
removed. A consumer treats a bill as opened before the lock only when its `created_at`, as the
end of its second (+1 s), is before `lockedAt`, comparing parsed dates:
`local_orders.created_at` is SQLite `YYYY-MM-DD HH:MM:SS` without a `Z`, and a string
comparison puts the space before `T`.

While locked, `POST /print/jobs` accepts only `documentType: "receipt"` for a paid bill of
this device's tenant and location, a base64 payload of at most 64 KB, and an active printer
of the device's location. The ESC/POS bytes still come from the client (the gateway has no
receipt renderer) and are not validated beyond their size, nor is the base64 itself. These
checks therefore do not stop a client from printing other content under the id of a paid
bill: they only bound the size and keep the job on a known, active printer of the location.
The first request for a document wins; a repeat returns the first job and ignores the new
payload.

## Health Endpoints

- `GET /live` — liveness probe (process is running)
- `GET /ready` — readiness probe (ready to accept traffic)
- `GET /build-info` — build metadata (name, version, node, platform)

## Local REST API

- `GET /api/device` — current device identity
- `POST /api/device` — register/update device `{ id, siteId, name }`
- `GET /api/config/:key` — read a local config value
- `PUT /api/config/:key` — write a local config value
- `GET /api/outbox/status` — pending, failed, retrying, stuck, held (waiting for the licence) and quarantined outbox counts, plus the age of the oldest pending row and the unfinished snapshot requests (`pendingSnapshotRequests`, `pendingSnapshotOrderIds`)
- `GET /api/inbox/status` — unprocessed inbox message count

## WebSocket (`/ws`)

Client messages:

```json
{ "type": "subscribe", "payload": { "channel": "orders" } }
{ "type": "unsubscribe", "payload": { "channel": "orders" } }
{ "type": "ping" }
```

The server replies with `connected`, `subscribed`, `unsubscribed`, `pong`, or `broadcast` events.

### Kitchen socket without the cloud (`/ws/kds-local`)

The kitchen screen's socket for when the cloud is gone, served from the gateway's own data. Open it with the gateway ticket (`POST /api/ws-ticket`, single use, 30 s) as `?ticket=`; tenant and location come from the device the ticket was issued to. Frames: `board:subscribe`, `board:snapshot:request` (client); `board:sync` (the body of `GET /api/backend/kds/board`, `source: 'local'`) and `order:updated` (`orderId` only) (server). It makes the same checks as the REST routes (origin, revoked gateway, pending or unlinked terminal, licence, a device unpaired while open) and closes with 4403 / 4423 / 4429 / 1009 / 4400. Details and limits: `docs/kds-gateway-cloud-outage.md`.

## Database

SQLite in WAL mode. Schema lives in `src/database/schema.sql`; migrations run automatically at startup via `src/database/migrate.ts` with a `schema_version` table for tracking.

Tables: `outbox`, `inbox`, `device`, `local_config`, `schema_version`.

## Background Workers (skeletons)

- **OutboxWorker** — polls the `outbox` table and delivers rows to the cloud (`src/components/outbox-worker.ts` documents the rules: retry with backoff, dead letter, per-order ordering).
  - KDS events (`kds.item.bumped.offline`, `order.status_changed.offline`) are answered in the response body. A licence refusal (HTTP 402 `subscription_expired` / `licence_blocked` / `no_entitlement`, HTTP 423, or a 200 with such a reason) HOLDS the event: it stays queued with `last_error` starting `Held: `, is sent again after `licenceHoldMs`, and counts as neither a failure nor a refusal. Held rows are listed under "Čeka licencu" on the admin page and as `held` in `GET /api/outbox/failed` (rows) and `GET /api/outbox/status` (`held`, count), not as stuck. A held bump sorts behind every other due row, so hundreds of them cannot keep a payment from being sent. Payments and an item void are not held back by a held bump; a bump that is finally sent for an item voided in the meantime is expected to be refused by the cloud with the contract's permanent reason `item_cancelled` (the cloud side is not part of this branch) and then dead-letters with that reason.
  - Only a well-formed JSON object with an unknown `status` counts as the cloud's answer: it is retried and, after `unknownStatusQuarantineAfter` (10) of them, quarantined (these answers are counted in their own column `outbox.unknown_answer_count`, added by the worker at start without a schema version bump, so they never add up with the 4xx refusals in `rejection_count`; a requeue resets both) (dead-lettered with a `Quarantine: ` reason, `status.quarantined`, marked "KARANTIN" on the admin page). An empty, cut or non-JSON 200 (captive portal, broken connection) is retried with ordinary backoff and never counted. `rejected` without a reason is quarantined at once.
  - Every other event (orders, payments, fiscal documents) is delivered only on cloud-api's own ack: a 200 with the JSON object `{"status": "accepted" | "duplicate" | "rejected", "eventId": <the event's id>}`. Any other 2xx (a captive portal's login page, an empty body, a JSON error, an ack for another event) is not an answer from the cloud: the row stays queued with `last_error` starting `Unexpected 2xx answer (not the cloud?)`, is retried with ordinary backoff, and is never counted as a refusal or dead-lettered.
  - **Licence hold for payments, orders and fiscal documents.** For these events too, an HTTP 402 with the code `subscription_expired`, `licence_blocked` or `no_entitlement` (in `code` or `reason`) and any HTTP 423 HOLD the event: it stays queued with `last_error` starting `Held: `, `retry_count`, `rejection_count` and `unknown_answer_count` are not touched, and it is sent again after `licenceHoldMs`. It is never dead-lettered, however many times the cloud answers so. Later rows of the same order wait behind it (per-aggregate order is unchanged), KDS rows of that order included (a KDS row waits for earlier non-KDS rows of its order); other orders are not affected, and a held KDS bump never holds back a payment. Only the held row itself is reported as `held` (its `last_error` starts `Held: `; it is the one listed under "Čeka licencu" and in `held` of `GET /api/outbox/status`). A row queued behind it is not attempted, so it has no `Held: ` marker and no failed attempt: it counts only in `pending` (and in `oldestPendingAgeSeconds`), is not `held`, not `retrying` and not `stuck` (a held head is excluded from the stuck list, so its `blockedCount` is not shown either), and is sent by itself after the head is delivered. Any other 402 (another or no code) is still a cloud refusal and dead-letters after `deadLetterAfterRejections`. A held payment is money the cloud does not know about yet: it shows up as `held` in the status and on the admin page, and `hasUnsyncedEvents` keeps blocking re-pairing. The licence has to be renewed (or support has to deal with it); there is no way to mark it processed by hand.
  - `snapshotRequired` answers are stored in `outbox_snapshot_requests` (without any employee assertion or token, with the tenant id) and handed to the snapshot hook in a separate pass that never delays delivery: at most `snapshotReplayPerPass` (10) per pass, each call cut off after `snapshotHookTimeoutMs` (5 s). A failed or timed-out call leaves the request pending with `attempts` and `last_error`. The local KDS board wires the hook (`components/kds/kds-sync-hooks.ts`, idempotent, forward-only); without a hook those requests wait in the table; `hasUnsyncedEvents` counts a pending request as unsynced work.
  - The KDS bump dates its event with `clampOccurredAt` and `TrustedClock.getFloorMs()` (`licensing/trusted-clock.ts`).
  - **Re-pairing with a held row.** `hasUnsyncedEvents` refuses to link the gateway to a different restaurant while any outbox row is not delivered, held rows included (a cancelled subscription keeps its kitchen events queued). The way out is to renew the licence of the old restaurant: the held rows, and the rows queued behind them, then go out on their own and the guard lifts. There is no honest discard: `processed_at` means "the cloud accepted this", and writing it by hand would report a kitchen event as delivered that the cloud never saw (and the follower rows behind it stay queued anyway). The operator page "skip" (and `POST /api/outbox/skip`) only dead-letters a row, and a dead-lettered row is still undelivered, so it keeps blocking re-pairing as well. An unfinished snapshot request (`outbox_snapshot_requests.done_at IS NULL`) blocks re-pairing in the same way even when every outbox row is delivered, so it is shown too: `GET /api/outbox/status` has `pendingSnapshotRequests` (count) and `pendingSnapshotOrderIds` (up to 50 order ids, no payloads), `GET /api/outbox/failed` has `snapshotRequests` (count and rows), and the operator page lists them under "Čeka stanje porudžbine" next to the held list. Such a request ends when the snapshot hook (the local KDS board's) has fetched the order; it has no operator action; the page says what is waiting and why linking is blocked. Until the licence returns, re-pairing to a different restaurant stays blocked. If the old subscription is gone for good, that is a product decision (an explicit, audited "abandon these events" action), not a SQL one-liner; contact the maintainers rather than editing the database.
- **InboxProcessor** — polls the `inbox` table with in-memory deduplication, marks messages processed. Apply logic to be implemented in later phases.
- **DeviceManager** — creates/reads the local device identity row.

## Instalacioni program (Windows)

Set up a gateway PC with one file: `UgostiteljskiPOS-Gateway-Setup.exe`. It
needs 64-bit Windows 10 or 11 and an administrator account.

The wizard is Inno Setup 6 (`installer/gateway.iss`) and only shows pages and
copies files. Every system change is made by one Node script,
`dist/installer/configure.js`, run by the bundled `node.exe`. It logs each
command with its exit code and stderr to `logs\install.log`. On failure it writes
one Serbian line to `logs\install-last-error.txt` and exits non-zero, and the
wizard shows that line and the log path instead of "Gotovo".

### What Setup.exe does

1. **Dobrodošli.** One sentence on what the PC becomes.
2. **Provera računara.** `preflight.js` runs from a temp folder before anything
   is installed. It checks: Windows 10/11 x64; at least 2 GB free on the
   ProgramData drive; at least one LAN address; the network profile (Public is a
   warning, not an error); cloud health (`/api/v1/health/live`, 5 s); and that
   port 13100 is free. Each failed check shows a Serbian fix sentence, and
   "Proveri ponovo" runs the checks again. Next stays blocked while any error is
   left. On an upgrade, port 13100 held by our own service counts as ok.
3. **Instalacija.** Files are copied, then `configure.js` creates `data\` and
   `logs\`, merges `.env` (temp file + rename, so a failure leaves the old one
   intact), points `current` at the new version, writes the WinSW XML, and runs:
   service install; `sc config` (auto start, `NT AUTHORITY\LocalService`);
   `sc failure` (restart after 5 s, 10 s, 60 s; counter reset after 24 h);
   `sc failureflag 1`; the firewall rule; the ACL on the ProgramData folder;
   service start. It then waits up to 60 s for `http://127.0.0.1:13100/live`.
4. **Stalna adresa.** Shows the PC's LAN addresses and asks for a DHCP
   reservation in the router. "Pokaži mi kako" opens the offline guide
   `uputstvo\stalna-adresa.html`. The page can be skipped.
5. **Poveži sa lokalom.** Opens the gateway's own page
   (`http://127.0.0.1:13100/`) in an Edge `--app` window. The owner adds the
   gateway in Upravljanje lokalom and types the claim code shown there.
   "Proveri vezu" reads `GET /api/setup-status` and shows the restaurant and
   location names, or says linking can be done later.
6. **Gotovo.** Shows the address and two buttons: "Odštampaj nalepnicu" opens
   `GET /nalepnica` (an A6 page with the address and a QR code, never the claim
   code), and "Otvori Upravljanje lokalom" opens `<admin-web>/locations/connect`.

The installed gateway listens on **13100**, not the default 3100: the installer
writes `PORT=13100` to `.env`. Linking makes the gateway exit with code 75 to
reload its identity; Windows recovery then restarts the service. An exit code
of 0 would look like a clean stop and the service would stay down. This
restart path, the WinSW wrapper and the `sc failure` recovery are not yet
verified on a real machine (M5, M6 in the owner checklist below).

### Install layout

Binaries go to Program Files, which only administrators can write. Everything
the gateway or the updater writes goes to ProgramData:

```
C:\Program Files\UgostiteljskiPOS Gateway\
  node\node.exe                                   bundled Node 24.22.3
  service\UgostiteljskiPOS-Gateway.exe, .xml      WinSW 2.12.0 and its config
  uputstvo\stalna-adresa.html
  unins000.exe
C:\ProgramData\UgostiteljskiPOS\Gateway\          ACL: SYSTEM F, Administrators F, LocalService M
  .env
  data\        DATA_DIR: site-gateway.db, cloud-link.json (DPAPI credential), snapshots\
  logs\        install.log, install-last-error.txt, service logs
  installs\<version>\   dist, node_modules, package.json, web\pos, web\kds, installer-defaults.json
  current      junction to installs\<version>
```

This is the `installs/<version>` + `current` layout the updater
(`src/update/update-installer.ts`) works on. `UPDATE_INSTALLS_ROOT` is the
ProgramData folder above.

**Upgrade over a restaurant's database.** When a start has to change the schema of an existing
`site-gateway.db` (Setup.exe upgrade or self-update), the gateway first writes a checked copy to
`data\pre-upgrade\site-gateway-v<old>-to-v<new>-<time>.db` (newest three kept). No good copy, no
migration: the database is left as it was and the start fails with a Serbian message.

Nothing puts the copy back by itself. A restore throws away everything written after the copy
(days of orders, if the new build ran for a while), so it is a decision for a person. To go back:
install the previous Setup (it starts the service itself, `configure.ts` ends with `start`), stop
the service again, then from the folder that holds `.env` and `data`:

```
<root>\current\node\node.exe <root>\current\dist\database\restore-cli.js data\pre-upgrade\<copy>.db
```

Then start the service. The database that was replaced stays beside it as
`site-gateway.db.<time>.bak`. Not tested on Windows.

The service is named `UgostiteljskiPOS-Gateway` and runs as LocalService. The
firewall rule `UgostiteljskiPOS Gateway (TCP 13100)` allows inbound TCP 13100 on
the **private** profile only. Node is never installed system-wide; `where node`
on the PC does not find the bundled one.

### Building Setup.exe

```bash
cd apps/site-gateway
UGPOS_CLOUD_API_URL=... UGPOS_ADMIN_WEB_URL=... npm run installer:build
```

PowerShell:

```powershell
cd apps/site-gateway
$env:UGPOS_CLOUD_API_URL='...'; $env:UGPOS_ADMIN_WEB_URL='...'; npm run installer:build
```

Output: `installer/out/UgostiteljskiPOS-Gateway-Setup.exe` (staging tree in
`installer/out/stage/`). The build needs Inno Setup 6.4 or newer
(`ISCC.exe`), network access, and the NAS Verdaccio token in `~/.npmrc` for the
`@platform/*` packages. It is not a CI step.

Run it from a checkout that is not nested inside another repository's folder.
In a worktree under `repo/` the build fails with `TS2688`, because TypeScript
also picks up the parent's `node_modules/@types`. The first build takes about
6 minutes (it installs the production dependencies into a scratch workspace,
`installer/out/ws`, and later builds reuse that cache).

| Variable                              | Required   | Becomes                                                           |
| ------------------------------------- | ---------- | ----------------------------------------------------------------- |
| `UGPOS_CLOUD_API_URL`                 | yes        | `CLOUD_API_URL`, pre-flight cloud check                           |
| `UGPOS_ADMIN_WEB_URL`                 | yes        | "Otvori Upravljanje lokalom" button                               |
| `UGPOS_CENTRAL_ADMIN_URL`             | production | `CENTRAL_ADMIN_URL`                                               |
| `UGPOS_CENTRAL_ADMIN_ROOT_KEYSET`     | production | `CENTRAL_ADMIN_ROOT_KEYSET` (base64); default for admin.ald1n.com |
| `UGPOS_EMPLOYEE_ASSERTION_PUBLIC_KEY` | no         | `EMPLOYEE_ASSERTION_PUBLIC_KEY`                                   |
| `UGPOS_UPDATE_TRUSTED_PUBLIC_KEY`     | production | `UPDATE_TRUSTED_PUBLIC_KEY` (Ed25519, see below)                  |
| `UGPOS_SIGN_COMMAND`                  | no         | Authenticode signing (see below)                                  |
| `UGPOS_BUILD_ENV`                     | yes        | `production` or `staging`, no default                             |

A `production` build stops, before it builds anything, without the Central admin address, its root key
set (the default for `admin.ald1n.com`) and the update public key. Only the Setup.exe signature stays a
warning (`UGPOS_SIGN_COMMAND`) until a certificate exists. The update key is the public key the update
manifests are signed with (`installer/signing/keygen.mjs`): `keyId:base64Spki` entries or a bare key,
separated by commas or spaces, every entry an Ed25519 SPKI key. The gateway drops an unusable entry
silently; the build refuses the whole value instead, naming the variable and never printing the key.
`UGPOS_EMPLOYEE_ASSERTION_PUBLIC_KEY` is still only reported as missing. A `staging` build keeps the
warnings.

`UGPOS_BUILD_ENV` must be set to exactly `production` or `staging`; the build fails otherwise (an
unset or mistyped value never means staging). It is written to `installer-defaults.json` as
`BUILD_ENV`, and `configure.js` and Setup's address check read it from there. No flag says "production".

`production` makes `UGPOS_CENTRAL_ADMIN_URL` mandatory and accepts only an https address of a
**public** host: no IP address, `localhost`, `.local`/`.lan`/`.internal` or single-label name, no
credentials, path, query or fragment, and no `stg`/`staging` label. The trust lies in the pinned root
key set, not in the domain, so any other public host is allowed but needs confirmation (below). Only
`admin.ald1n.com` goes without it; `pos.ald1n.com` (the restaurants' admin-web) and every other
`ald1n.com` subdomain count as another host, because they are the wrong address for this field.
`staging` keeps its looser rules (http, LAN hosts). The address is stored normalized: host in lower
case, no trailing dot (Node's TLS does not match a host with one), no default port, no trailing
slash. A staging build without an address leaves the wizard field empty.

The rules exist once, in `src/installer/central-admin-url.js` (plain JavaScript with JSDoc types, so
the release build needs no type stripping and runs on Node 20). `build.mjs` imports that file,
`configure.ts` imports it (tsc compiles it with `allowJs` into `dist/installer/`), and Setup runs the
compiled `dist/installer/check-central-admin-url.js` with its bundled `node.exe` (Node 24.22.3, see
`installer/versions.json`); `gateway.iss` has no rules of its own.

Setup.exe asks for the Centralni Admin address in one wizard step that is always shown. Prefill, in
order: `/CentralAdminUrl=<url>` on the command line, the address already in the installed `.env`
(an empty `CENTRAL_ADMIN_URL=` counts as none; single or double quotes around it are removed), the
build's address. What the step holds is written to `.env`, so this is also how the address is changed
later (run Setup again, or `/CentralAdminUrl=` in a silent run). A production Setup applies the
production rules to it, so a staging address left in `.env` blocks the upgrade until it is changed.

For any host other than `admin.ald1n.com` the wizard shows "Adresa nije admin.ald1n.com. Nastavi samo ako je to
namerno." and goes on only after a Yes. In a `/SILENT` or `/VERYSILENT` run the address is checked in
`InitializeSetup`, before the service is stopped or a file is copied; a refused address ends Setup
with exit code 1, and any host other than `admin.ald1n.com` is accepted only with `/AllowOtherCentralAdmin=1`.
This also holds for an upgrade: a silent upgrade of a gateway whose `.env` already holds another
host fails until `/AllowOtherCentralAdmin=1` is added (the wizard asks instead). That includes an
existing `.env` with `developer.ald1n.com` or the bare `ald1n.com`: both now stop a silent upgrade
with exit code 1 unless the switch is given (intended). The
address already in `.env` is read by the same parser `configure.js` uses (spaces around `=`,
`export`, either quote style, inline comments); if `.env` exists but cannot be read, a silent run
fails and asks for `/CentralAdminUrl=` rather than fall back to the built-in address.

In `mergeEnv`, an empty value (`KEY=`) counts as absent for every key the build has a default for
(`CLOUD_API_URL`, `CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_ROOT_KEYSET`, the two public keys, `LOG_LEVEL`),
so a blank `LOG_LEVEL=` becomes `info`; keys without a default are left alone.

A production Setup refuses test-environment names: any label `stg` or `staging`, and a subdomain
label (left of the registered domain) that has `stg`, `dev`, `test`, `staging`, `qa`, `uat`, `stage`,
`sandbox`, `demo` or `preprod` as a whole hyphen-separated part (`admin-stg.ald1n.com`,
`stg-admin.ald1n.com`, `test.ald1n.com`, `admin-qa.ald1n.com`, `demo.ald1n.com`); a longer word such
as `backstage` is not a match, and the registered domain itself (`test-kafe.rs`, `demo-kafe.rs`) stays
valid. Under the Serbian second-level suffixes `co.rs`, `org.rs`, `in.rs`, `edu.rs`, `ac.rs` and
`gov.rs` the registered domain has three labels, so `admin.demo.co.rs` is allowed (a confirmed
foreign host) and `demo.cafe.co.rs` is refused; other multi-label suffixes (`co.uk`) are not
known and are treated as having a two-label registered domain. A port other than the https default (`:8443`) is not refused but is treated like any other
host: the wizard asks, a silent run needs `/AllowOtherCentralAdmin=1`.
When `.env` holds `CENTRAL_ADMIN_URL` more than once, the last non-empty one counts (that is what
`util.parseEnv`, the gateway's loader, keeps).

A host is accepted only if it is made of letters, digits, dots and hyphens (an IDN is stored as
punycode, `xn--...`, and shown that way in the warning); `%22`, `%27`, `%24` and the like are refused.

#### What the tests cover, and the manual Windows check

The build ends with a startup smoke run in the bundled `node.exe`: a new database must reach the `SCHEMA_VERSION` of the same `dist`, and a database built from the v30 schema (`installer/fixtures/schema-v30.sql`, with one row of data) must be lifted to that version with its data, one `schema_version` row and a clean `integrity_check`. Refresh the fixture before a long run of migrations; `src/database/upgrade-from-v30.test.ts` does the same upgrade on the source in the normal suite.

CI runs on Ubuntu only. The address rules, the normalization, the `installer-defaults.json` parsing and
`prepareInstallEnv` (what `configure.js` decides before it touches the machine) are pure and tested on
every OS (`installer/central-admin-url.test.mjs`, `installer/production-build-urls.test.mjs`). The CLI
tests of `configure.js` (`src/installer/configure.test.ts`, "CLI") run only on Windows, and the Pascal
in `installer/gateway.iss` is not run by any test. A Windows run (the CLI tests, plus the sandbox
check below) covers them before a release.

##### What the static silent check does not prove

`installer/gateway-silent.test.mjs` reads `gateway.iss` as text (CI has no Windows job) and fails when a
dialog call leaves the shape the silent path relies on: a plain `MsgBox` outside `not WizardSilent` /
`not UninstallSilent`, a refused address that no longer ends in `SuppressibleMsgBox` and `Result := False`,
a configure failure without `ExitProcess(4)`. It does not prove that Inno Setup skips the wizard pages in
a `/VERYSILENT` run (`CurPageChanged` still calls `OpenBrowserApp` for the link page), that
`InitializeSetup` returning `False` gives exit code 1, that `/SUPPRESSMSGBOXES` silences every box, or
that the service stays untouched. Only the Windows Sandbox run (checklist below, steps 2 to 4) shows
that; the test never replaces it.

Windows Sandbox checklist for the Pascal parts (production Setup.exe, built with
`UGPOS_BUILD_ENV=production`; run the commands in an elevated PowerShell in the folder with the
installer; `$S` is `.\UgostiteljskiPOS-Gateway-Setup.exe`):

1. BOM: `(Get-Content .\gateway.iss -Encoding Byte -TotalCount 3) -join ' '` in `installer\` prints
   `239 187 191`. Open the wizard and check that Serbian letters (č, š, ž) display correctly.
2. Silent, host outside ald1n.com, no switch: install once so the service exists, then run
   `& $S /VERYSILENT /SUPPRESSMSGBOXES /CentralAdminUrl=https://admin.example.rs; $LASTEXITCODE`. Expect exit code 1
   with no dialog (without `/SUPPRESSMSGBOXES` the refusal box waits for a click),
   the service still `Running` (`sc.exe query UgostiteljskiPOS-Gateway`), and no new folder under
   `C:\ProgramData\UgostiteljskiPOS\Gateway\installs\`. The Setup log (`/LOG=setup.log`) has
   "Central admin address refused".
3. Same command with `/AllowOtherCentralAdmin=1` added: exit code 0 with no confirmation dialog (the
   wizard's Yes/No box is skipped in a silent run; `NextButtonClick` runs there too), and `.env` has
   `CENTRAL_ADMIN_URL=https://admin.example.rs`.
   3a. Silent upgrade with a foreign host already in `.env`: with `CENTRAL_ADMIN_URL = https://admin.example.rs`
   (spaces around `=` on purpose) in `.env`, run `& $S /VERYSILENT /SUPPRESSMSGBOXES; $LASTEXITCODE`. Expect exit code 1
   (the foreign host needs `/AllowOtherCentralAdmin=1`) and `.env` unchanged; with the switch added it
   exits 0 and `.env` still has that address, not the built-in one.
4. Silent, refused address (`/CentralAdminUrl=https://nas.local.` and `http://admin.ald1n.com`, with
   `/VERYSILENT /SUPPRESSMSGBOXES`): exit code 1 and the service untouched.
5. Wizard: run `& $S /CentralAdminUrl=https://admin.other.example`. On the "Centralni Admin" step press
   Next. The message "Adresa nije admin.ald1n.com. Nastavi samo ako je to namerno." appears with the
   address below it; "No" stays on the step, "Yes" continues.
6. Wizard: the same step with `https://admin.ald1n.com` goes on without a message; with
   `https://192.168.1.199` or an address with a path it shows the refusal and stays.

Manual check on a clean Windows Sandbox with a production Setup.exe: the step shows
`https://admin.ald1n.com`; `http://admin.ald1n.com`, `https://admin.stg.ald1n.com`,
`https://admin-stg.ald1n.com`, `https://stg-admin.ald1n.com`, `https://admin-dev.ald1n.com`, `https://admin-qa.ald1n.com`, `https://demo.ald1n.com`, `https://nas.local.`, `https://192.168.1.199`, an address with a path and one with `user@` are refused
with a message; `https://admin.example.rs`, `https://pos.ald1n.com` (another `ald1n.com` subdomain) and `https://admin.ald1n.com:8443` (any port other than the default) ask for confirmation, and a silent run needs `/AllowOtherCentralAdmin=1` for them; after install `.env` has the typed
value; running Setup again shows the `.env` value (also when it is in double quotes), and changing it
changes `.env`; with `CENTRAL_ADMIN_URL=https://x.stg.ald1n.com` in `.env` the upgrade stops at the
step; `/VERYSILENT /SUPPRESSMSGBOXES /CentralAdminUrl=https://nas.local.` exits 1 before the service is
touched; `/VERYSILENT /SUPPRESSMSGBOXES /CentralAdminUrl=https://admin.example.rs` exits 1 and the same
with `/AllowOtherCentralAdmin=1` installs.

Silent runs always need `/SUPPRESSMSGBOXES`: Inno Setup shows the `MsgBox` dialogs of a script even
under `/VERYSILENT`, and only `SuppressibleMsgBox` obeys the switch. Every box a silent Setup or
silent uninstall can reach is a `SuppressibleMsgBox` with the default answer OK (refuse, exit code 1 or
4); the Yes/No and wizard-button boxes are never reached silently. This was read from the Inno Setup
documentation (command line, `NextButtonClick`, `SuppressibleMsgBox`), not run.

Without one of the two required values the build refuses to start. A production
build also refuses to start without the root keyset: for admin.ald1n.com it is
pinned by default, for any other address `UGPOS_CENTRAL_ADMIN_ROOT_KEYSET` must be
given. The build reads the pin the way the gateway does (JSON, or base64 of it with
either alphabet and an optional BOM) and checks its structure: `issued_at` and
`active_from`/`active_until` as UTC times, unique `key_id`, `public_key` as
canonical base64url of 32 bytes, at least one open key. Any pin that fails stops
every build, staging too, and the `.env` always gets it as standard base64. It does
NOT check the signature of a signed set, nor that `issued_at` is not more than 24 h
ahead (that depends on the clock when the gateway starts), so a pin can pass the
build and still lock the gateway (`root_keyset_invalid`). Other missing optional
values, and the root keyset in a staging build, are listed in the first build step
("inputs and toolchain cache"), each with a `!` prefix. A gateway installed without
the root keyset runs, but stays hard-locked (see "Licence" above) until
`CENTRAL_ADMIN_ROOT_KEYSET` is added to `.env` and the service is restarted.
`CENTRAL_ADMIN_ALLOW_INSECURE` is never written by the build or the installer.

Runtime defaults such as `CLOUD_API_URL`, `CENTRAL_ADMIN_URL` and the three key
inputs are written to `.env` only when absent. An upgrade keeps values changed
by the owner or a technician. The installer always overwrites its own keys:
`NODE_ENV`, `PORT`, `HOST`, `DATA_DIR`, `POS_WEB_DIST`, `KDS_WEB_DIST`,
`UPDATE_INSTALLS_ROOT`, `UPDATE_CURRENT_VERSION`.

### Toolchain cache

The build does not download Node or WinSW. `installer/versions.json` pins both
by version, URL and SHA-256. The files must already be in
`installer/.cache/` (gitignored, like `installer/out/`):

| File                        | Version | Source                               |
| --------------------------- | ------- | ------------------------------------ |
| `node-v24.22.3-win-x64.zip` | 24.22.3 | `https://nodejs.org/dist/v24.22.3/`  |
| `WinSW.NET461.exe`          | 2.12.0  | GitHub release `winsw/winsw` v2.12.0 |

On this machine both are kept in `D:\Claude\Ugostiteljski POS\build-tools\downloads\`;
copy them into `installer/.cache/`. A missing file, or one whose SHA-256 does
not match `versions.json`, stops the build with the expected and actual hash.
Node's hash matches the one nodejs.org publishes. WinSW is unsigned upstream
and publishes no digest; its hash was pinned at the first download over TLS from
the official release, so the pin detects a changed file but does not prove the
first one was genuine.

Node 24.22.3 LTS is bundled because Node 20 is end of life. The build fetches
the better-sqlite3 prebuilt binary for that exact Node version, and fails
unless the **bundled** `node.exe` opens an in-memory database. The Serbian
wizard text is `installer/SerbianLatin.isl`, committed.

### Signing

Setup.exe is unsigned for now, so Windows SmartScreen stops it on first run.
Open the details link in the SmartScreen window and click "Ipak pokreni". To sign, set
`UGPOS_SIGN_COMMAND` to a signtool command line Inno Setup understands (for
example `signtool sign /fd sha256 /a $f`). The build then passes it to ISCC as
the `ugpos` sign tool, and both Setup.exe and `unins000.exe` are signed.
Authenticode needs an X.509 code-signing certificate; the Ed25519 key that signs
updates (ADR-0021) cannot be used for it. Options, the exact command and the checks after signing:
`docs/deploy/podpisivanje-setup-exe.md`.

### Update bundle

`node installer/build.mjs --update-zip` (same environment as a normal build, add
`--stage-only` to skip ISCC) also writes, after the stage passes its checks,
`installer/out/update/bundle-<version>.zip`: the whole of `stage/app`
(`dist`, `node_modules`, `web/pos`, `web/kds`, `package.json`) except
`installer-defaults.json`. Next to it are `bundle-<version>.zip.sha256` and
`manifest.unsigned.json` (`version`, `bundleSha256`, `bundleBytes`, `nodeAbi`,
`unsigned: true`). The build never reads the signing key: the manifest must be
signed separately, and the build refuses when the zip's `package.json` version
differs from the manifest version. `nodeAbi` comes from the bundled `node.exe`;
a different ABI needs a new Setup.exe, not an update.

### Uninstall

Uninstall stops and removes the service, deletes the firewall rule, and removes
`current` (as a link, first) and `installs\`. It asks
"Obrisati i podatke lokala (baza, veza sa oblakom)? Ovo se ne može poništiti."
with **Ne** as the default. On Ne, or on a silent uninstall, `data\` and `.env`
stay, so a reinstall on the same PC is still linked (the DPAPI LocalMachine
credential opens again). Only Da deletes the whole ProgramData folder.

### Manual owner checklist

The full, current list (M1–M16, with a result column) is
`docs/runbooks/gateway-setup-manual-checklist.md`. The table below is an older
short copy that stops at M12 and does not include M13–M16.

None of the wizard's behaviour is covered by an automated test. The unit tests
cover the pre-flight checks, `configure.js` (argv, `.env` merge, WinSW XML) and
the build helpers; ISCC compiling the script is the only check of
`gateway.iss`. Run this list on clean Windows 10 and Windows 11 x64 VMs with a
real, elevated install before a release:

| #   | Action                                                                                  | Expected                                                                                        |
| --- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| M1  | Run the unsigned Setup                                                                  | SmartScreen asks "Ipak pokreni"                                                                 |
| M2  | Pre-flight with the cable out                                                           | network and cloud ✗ with a sentence; replug → "Proveri ponovo" turns green                      |
| M2  | Port 13100 held by `$l=[Net.Sockets.TcpListener]::new('0.0.0.0',13100);$l.Start()`      | port ✗                                                                                          |
| M2  | Network set to Public                                                                   | profile warns                                                                                   |
| M3  | `sc.exe qc UgostiteljskiPOS-Gateway`                                                    | `AUTO_START`, `NT AUTHORITY\LocalService`                                                       |
| M3  | `sc.exe qfailure UgostiteljskiPOS-Gateway`                                              | 3 × RESTART                                                                                     |
| M3  | `Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)"` + port filter | TCP 13100, Private, Inbound                                                                     |
| M4  | `where node` in a new cmd                                                               | not found (unless Node was already installed)                                                   |
| M5  | End `node.exe` in Task Manager                                                          | `/live` answers again within 15 s                                                               |
| M6  | Link with the claim code in the Edge window                                             | window turns green by itself; service running again within 30 s; "Proveri vezu" shows the names |
| M7  | Reboot, do not log in                                                                   | a tablet opens `http://<ip>:13100/` and sees the chooser                                        |
| M8  | Print the sticker                                                                       | one A6 page; phone scan opens the address                                                       |
| M9  | Standard user: `type C:\ProgramData\UgostiteljskiPOS\Gateway\data\cloud-link.json`      | Access denied                                                                                   |
| M10 | Install a newer Setup over this one                                                     | `.env` kept, still linked, `current` → new version                                              |
| M11 | Uninstall, answer Ne                                                                    | `sc.exe query` → 1060, firewall rule gone, `data\` present; reinstall → still linked            |
| M11 | Uninstall, answer Da                                                                    | the ProgramData folder is gone                                                                  |
| M12 | Later, with a certificate: build with `UGPOS_SIGN_COMMAND`                              | `Get-AuthenticodeSignature` Valid on Setup and `unins000.exe`                                   |

### Known gaps

- **Update restart and rollback (unit-tested only).** The updater no longer uses
  `node-windows`. After swapping `current` it exits with code 75 and the WinSW
  recovery actions restart the service, which starts `current\dist\boot.js`
  (`src/update/guarded-start.ts`). Before the swap it writes
  `data\update-pending.json` (`from`, `to`, `bootCount`, `deadline`). `boot.js`
  counts every start in it and rolls `current` back to `from` (and exits 75
  again) after 3 starts, when `main.js` cannot be loaded, or when
  `/health/ready` is not up before the 5 minute deadline. Success deletes the
  marker, rewrites `UPDATE_CURRENT_VERSION` in `.env` and prunes old versions.
  Not yet run through a real Windows service: see M16 in
  `docs/runbooks/gateway-setup-manual-checklist.md`.
- Nothing signs update manifests yet, and the cloud-api route that serves
  `/updates/...` does not exist. Both are owner decisions (who holds the Ed25519
  private key, key rotation by `keyId`).
- `infrastructure/docker/Dockerfile.site-gateway` still uses Node 20 (end of
  life), while Setup.exe bundles Node 24.

The old `npm run service:*` scripts (node-windows) were removed: they crashed
with `require is not defined` in this ES module package and would have
registered a second service under a different name.

Linux (systemd) and macOS (launchd) have no installer. Outside Windows the
gateway runs from the Docker image (`infrastructure/docker/Dockerfile.site-gateway`).
