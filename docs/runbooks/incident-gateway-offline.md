# Incident: A Restaurant's Site Gateway Shows OFFLINE (Central/Support Perspective)

**Status:** Draft, written against the real code in this session and not yet
rehearsed as a live drill (no staging fleet exists in this environment —
see `docs/runbooks/production-deployment.md` for the project's
honesty-first convention).

**Scope and vantage point — read this first:** this document is written
from **central support's** point of view: an operator looking at the fleet
view sees one restaurant's Site Gateway reported `OFFLINE`, while cloud-api
itself is healthy and every other location is fine. This is the mirror
image of `docs/runbooks/incident-cloud-api-outage.md` (cloud itself is
down, every restaurant affected). It is **not** the "what does a restaurant
do when its own Gateway can't reach the internet" case — that operational
guidance already lives in `docs/architecture/deployment-topology.md` §7.2
and `docs/runbooks/local-recovery-procedure.md` (local disk-loss recovery)
and in the offline-capability description in
`docs/runbooks/incident-cloud-api-outage.md` §2 (which applies here too,
from the restaurant's side, once you know what's actually happening).

---

## 1. How central support sees this

### 1.1 The fleet view

`GET /central/health/summary`
(`apps/cloud-api/src/modules/central-admin/central-health.service.ts`,
`CentralHealthController`, guarded by `CentralAuthGuard` like every other
`/central/*` route — this is a central-admin/support action, never reachable
by a tenant or tenant employee) returns, among other counters:

```
onlineGateways
offlineGateways
```

These are computed as a split of `devices` rows where `device_type =
'site_gateway'` and `status = 'active'`: `onlineGateways` is the subset
whose `last_seen_at` is within `DEVICE_ONLINE_THRESHOLD_MS` (see §1.2); the
rest are `offlineGateways`. The two numbers are derived from the **same**
underlying query (one count, one sub-count), so they're always internally
consistent with each other — see the comment in `central-health.service.ts`
for why this was deliberately structured as a sub-count instead of two
independent queries.

For a **per-location, per-device** breakdown (not just an aggregate fleet
count), `GET /central/devices?tenantId=` (`central-device.controller.ts` /
`central-device.service.ts`) lists every device across all tenants
(optionally filtered to one), each row including `lastSeenAt` and a derived
online/offline status via the same threshold — this is how support finds
**which specific restaurant's** gateway is the one that's down, not just
that the fleet-wide offline count went up by one.

### 1.2 The heartbeat mechanism

`POST /devices/:id/heartbeat` (`apps/cloud-api/src/modules/devices/
device.controller.ts`, `DeviceService.heartbeat`) is the mechanism that
refreshes `devices.last_seen_at`. It is:

- `@SkipAuth()` — device-credential authenticated (the Gateway's own
  per-device credential from pairing), not a tenant JWT.
- Rate-limited with `@Throttle({ default: { limit: 12, ttl: 60_000 } })` —
  the comment in the controller explains why: heartbeats are naturally
  low-frequency (one per interval per device), so a low per-route limit
  still lets a misbehaving/misconfigured gateway be rejected instead of
  flooding the endpoint or the DB with UPDATEs.

`DEVICE_ONLINE_THRESHOLD_MS` (`central-device.service.ts`) is **3
minutes**, chosen — per that file's own comment — as "several multiples" of
the Site Gateway's own heartbeat interval (~45s, `HEARTBEAT_INTERVAL_MS` in
`apps/site-gateway`), so a couple of missed/delayed beats from a brief
network blip don't flip a healthy gateway to `OFFLINE`, while a genuine
outage is still caught within a few minutes. This is documented as
arbitrary — no product-defined SLA exists yet — so do not treat "3 minutes"
as a hard contractual number when talking to a restaurant owner.

**What `OFFLINE` actually means, precisely:** the Gateway at that location
has not successfully called `POST /devices/:id/heartbeat` in over 3
minutes. It does **not** by itself tell you _why_ — a genuinely crashed
Gateway process, a restaurant-side ISP/power outage, a firewall change that
broke the outbound TLS connection, or (less likely, since heartbeat is a
separate lightweight call) a Gateway that's alive locally but whose WAN
link specifically is down all look identical from this one signal.

---

## 2. What this means for the restaurant (and what to tell them)

Cross-reference `docs/runbooks/incident-cloud-api-outage.md` §2 for the
detailed, honest breakdown of what a Site Gateway can and cannot do
offline — the same limits apply here, because from the restaurant's own
local network, "my Gateway can't reach the cloud" looks the same whether
the cause is a cloud outage or a local WAN/ISP problem. Specifically, while
this location's Gateway is unreachable from the cloud side:

- **Still works locally (slices 1-3 of the offline-order-creation spec):**
  opening new orders/seating tables, adding items to an order, sending to
  kitchen, and capturing a **cash** payment — all write to the Gateway's
  local SQLite (`local_orders`, `local_order_items`, `local_payments`) and
  an outbox row, per
  `docs/superpowers/specs/2026-08-18-offline-order-creation.md` §1/§8/§10.
  Also: printing, local fiscal adapter where configured, POS↔KDS realtime
  via the Gateway's own WebSocket.
- **Does NOT work locally:** card/terminal payments (permanently
  cloud-direct — a card payment needs a live connection to the terminal/
  gateway, see spec §10), opening/closing a cash shift, and a device's
  first-ever catalog/location lookup if it hasn't cached one already —
  these are blocked for the duration, regardless of whether the _specific_
  cause is this Gateway's WAN link or a wider cloud outage. Also still
  cloud-direct: voiding/editing an item before it's sent, and multi-device
  visibility of an order created locally on another device at the same
  site (see spec §8/§9 for the full deferred list).

**The correct sentence for support to say to the restaurant:** "We can see
your Gateway hasn't checked in with us for [N minutes] — can you confirm
the internet connection at the restaurant is up, and that the Gateway
service/PC is running? Staff can keep opening tables, ringing in orders,
sending them to the kitchen, and taking cash payment — the system only
can't take card payments or open/close a cash shift until the connection
is back. Nothing is lost, it'll all sync automatically the moment it
reconnects." Do not say "everything still works" (card payments and cash
shifts don't, per the deferred list above) and do not say "your data might
be lost" (it isn't — see §3).

---

## 3. What recovers automatically vs. what needs manual intervention

### 3.1 Automatic — the outbox worker

The Gateway's `OutboxWorker` (`apps/site-gateway/src/components/
outbox-worker.ts`, default `SYNC_POLL_INTERVAL_MS` = 1s) has been polling
and retrying the entire time the Gateway was unreachable, accumulating any
locally-created-but-unsynced rows (e.g. `order.created.offline` events) in
its own local SQLite outbox. **The moment WAN connectivity returns, the
worker resumes draining automatically** — no support/central action
required to "push" the backlog through. Once a heartbeat succeeds again,
`devices.last_seen_at` refreshes and the fleet view flips that gateway back
to `ONLINE` within one `POST /devices/:id/heartbeat` cycle (well inside the
3-minute threshold, since the heartbeat interval is ~45s).

Support can confirm the backlog actually drained, once the restaurant
reports the gateway is back, via:

- The fleet view (`GET /central/devices?tenantId=`) showing the location
  back to `ONLINE`.
- If VPN/Tailscale/direct network access to that location's Gateway exists,
  `GET /metrics` on the Gateway itself
  (`apps/site-gateway/src/components/metrics.service.ts`, see
  `docs/runbooks/production-deployment.md` §1.3) exposes
  `outbox_pending_count` and `outbox_oldest_pending_age_seconds` — both
  should trend to 0 shortly after reconnection. There is currently **no
  cloud-side aggregation of these per-gateway metrics** (documented gap,
  see production-deployment.md §1.3) — confirming drain today means
  reaching the gateway's own `/metrics` directly, not a central dashboard.

### 3.2 Manual — what does NOT resolve itself

- **Diagnosing _why_ the gateway went offline** is inherently manual —
  the heartbeat gap alone doesn't distinguish "restaurant's ISP is down"
  from "Gateway process crashed" from "restaurant unplugged the machine."
  This requires either a phone call to the restaurant or, if remote access
  to the Gateway is configured (VPN/Tailscale), checking the Gateway
  process/service status and its own logs directly.
- **A Gateway that crashed and did not restart on its own** — Site Gateway
  runs as an OS service (`docs/architecture/deployment-topology.md` §3.1:
  "Windows service / Linux service"), so a properly configured service
  manager should restart it automatically on crash; if it doesn't come back
  after a restart attempt, that's a manual on-site or remote-hands
  intervention, not something the sync architecture can fix.
- **Revoking a genuinely lost/stolen device.** `POST /devices/:id/revoke`
  (`device.controller.ts`, admin-permission-gated) is a manual action —
  the system will never auto-revoke a device just because it's been
  offline a while, since "offline" and "lost" are very different
  situations and conflating them would be dangerous (a restaurant with a
  multi-day internet outage should not lose its paired device credential).
- **Data genuinely lost to a local disk failure co-occurring with the WAN
  outage** — a heartbeat gap by itself never implies data loss (the outbox
  pattern exists precisely to survive a WAN-down window intact); but if the
  _underlying_ cause turns out to be a failed Gateway disk rather than a
  network problem, hand off to
  `docs/runbooks/local-recovery-procedure.md`, which is the honest
  treatment of that genuinely-different failure mode (and where recovery is
  **not** automatic).

---

## 4. Quick reference

| Signal                                            | Where                                     | Meaning                                                                 |
| ------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `GET /central/health/summary` → `offlineGateways` | Fleet-wide count                          | At least one gateway hasn't heartbeat in >3min; does not identify which |
| `GET /central/devices?tenantId=`                  | Per-tenant/per-device list                | Identifies the specific location + `lastSeenAt`                         |
| `POST /devices/:id/heartbeat`                     | Gateway → cloud-api                       | The mechanism being missed; ~45s interval, 3min offline threshold       |
| Gateway `GET /metrics` → `outbox_pending_count`   | Direct to the Gateway (VPN/local network) | Confirms backlog size/drain progress; not centrally aggregated          |
| `POST /devices/:id/revoke`                        | Admin action                              | Manual only — never automatic from an offline signal                    |

---

## 5. References

- `apps/cloud-api/src/modules/central-admin/central-health.service.ts` /
  `central-health.controller.ts` — `/central/health/summary`.
- `apps/cloud-api/src/modules/central-admin/central-device.service.ts` /
  `central-device.controller.ts` — `/central/devices`, `DEVICE_ONLINE_
THRESHOLD_MS`.
- `apps/cloud-api/src/modules/devices/device.controller.ts` — `POST
/devices/:id/heartbeat`, `POST /devices/:id/revoke`.
- `apps/site-gateway/src/components/outbox-worker.ts` — automatic drain
  mechanism.
- `apps/site-gateway/src/components/metrics.service.ts` — per-gateway
  `outbox_pending_count`/`outbox_oldest_pending_age_seconds`.
- `docs/superpowers/specs/2026-08-18-offline-order-creation.md` — real,
  current scope of what works locally.
- `docs/runbooks/incident-cloud-api-outage.md` — the inverse scenario
  (cloud down, every location affected) and the fuller offline-capability
  breakdown this document cross-references.
- `docs/runbooks/local-recovery-procedure.md` — genuinely different failure
  mode (local disk loss), not to be conflated with a WAN/heartbeat gap.
- `docs/architecture/deployment-topology.md` §3, §4.4 — Gateway deployment
  form and device management fields.
