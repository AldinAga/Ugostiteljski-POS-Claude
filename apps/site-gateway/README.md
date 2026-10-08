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
linked through the wizard. `CLOUD_API_URL` and `ENTITLEMENT_PUBLIC_KEY` from the
environment are kept. The linking route is exempt from hard lock, since linking
is how a locked gateway obtains a licence. To re-link, stop the gateway, delete
`cloud-link.json`, revoke the old device in the cloud, and run the wizard again.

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
