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
scripts/                  # OS service install/control (node-windows)
```

## Quick Start

```bash
npm install
npm run dev           # development with hot reload (tsx watch)
```

## Production Build & Run

```bash
npm run build
npm start             # node dist/main.js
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
(`http://<gateway>:3100/kasa/`, `/kuhinja/`), and the browser keeps their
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
startup, so a truncated paste fails loudly. Without it nothing can be verified and
the gateway stays hard-locked; an activation code received meanwhile is kept and
used once the key set is configured and the gateway restarted.

**Hard-lock reasons** (`reasonCode`, Serbian `reason` shown on the till):
`ENTITLEMENT_MISSING` / `ENTITLEMENT_MISSING_OFFLINE` (not activated, or no
verifiable licence), `ENTITLEMENT_EXPIRED`, `ENTITLEMENT_SUSPENDED`,
`CLOCK_TAMPER_SUSPECTED` (clock set back behind trusted server time),
`INSTALLATION_REVOKED` (the installation was revoked in Centralni admin; permanent
for this installation, the gateway must be paired again as a new one). In every
locked state the allow-list (`ENTITLEMENT_HARD_LOCK_ACTIONS`) keeps working.

## Health Endpoints

- `GET /live` — liveness probe (process is running)
- `GET /ready` — readiness probe (ready to accept traffic)
- `GET /build-info` — build metadata (name, version, node, platform)

## Local REST API

- `GET /api/device` — current device identity
- `POST /api/device` — register/update device `{ id, siteId, name }`
- `GET /api/config/:key` — read a local config value
- `PUT /api/config/:key` — write a local config value
- `GET /api/outbox/status` — pending + failed outbox message counts
- `GET /api/inbox/status` — unprocessed inbox message count

## WebSocket (`/ws`)

Client messages:

```json
{ "type": "subscribe", "payload": { "channel": "orders" } }
{ "type": "unsubscribe", "payload": { "channel": "orders" } }
{ "type": "ping" }
```

The server replies with `connected`, `subscribed`, `unsubscribed`, `pong`, or `broadcast` events.

## Database

SQLite in WAL mode. Schema lives in `src/database/schema.sql`; migrations run automatically at startup via `src/database/migrate.ts` with a `schema_version` table for tracking.

Tables: `outbox`, `inbox`, `device`, `local_config`, `schema_version`.

## Background Workers (skeletons)

- **OutboxWorker** — polls the `outbox` table, marks messages processed, increments `retry_count` on failure (max 5). Delivery logic to be implemented in later phases.
- **InboxProcessor** — polls the `inbox` table with in-memory deduplication, marks messages processed. Apply logic to be implemented in later phases.
- **DeviceManager** — creates/reads the local device identity row.

## Run as OS Service (Windows)

Requires admin. `node-windows` wraps the built `dist/main.js`.

```bash
npm run build
npm run service:install      # install + auto-start the Windows service
npm run service:start        # start the service
npm run service:stop         # stop the service
npm run service:uninstall    # remove the service
```

> Note: the service install scripts currently target Windows via `node-windows`. For Linux/systemd or macOS launchd, equivalents should be added before deployment.
