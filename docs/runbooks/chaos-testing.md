# Chaos Testing — Offline-POS Resilience Claims

**Status:** Two real, executable, passing test suites exist and were run in
this session (`apps/site-gateway`, real `vitest`, real HTTP/SQLite — command
output reported in §2 below). Everything involving a real network partition,
real Postgres failover, or a real k8s/process kill is a **designed-but-
unexecutable-here procedure** (§4) — no Docker daemon, no live cloud-api,
no live Postgres, no Kubernetes cluster exists in this sandbox (same
constraint as `infrastructure/load-testing/README.md`, which this document
follows the tone/honesty convention of). Do not read this as "chaos testing
implemented" in the infrastructure sense (toxiproxy, `tc netem`, pod-kill
automation) — read it as "the system's specific, documented resilience
_claims_ are proven true against real code, real HTTP, and real SQLite,
within a single-process sandbox," plus a concrete plan for the rest.

**Scope discipline:** this document does not re-explain the offline-POS
architecture — see `docs/superpowers/specs/2026-08-18-offline-order-creation.md`
for the full design (client-generated UUID identity, transactional-outbox
pattern, cloud-side idempotent effect application). It does not duplicate
`docs/runbooks/incident-cloud-api-outage.md` (cloud-down operational
runbook) or `docs/runbooks/incident-gateway-offline.md` (one Gateway
offline from central's view) — those are "what does an operator do,"
this is "what proves the resilience claims are actually true, and how to
extend that proof to a real environment."

---

## 1. What is actually being tested, and why these three things specifically

The offline-POS spec makes three concrete, falsifiable resilience claims.
Prior to this session, only one load test existed
(`infrastructure/load-testing/pos-critical-path.js`), and it is explicitly
**not** a chaos/fault-injection test — it's a happy-path k6 script against a
fully-healthy cloud-api (see that script's own `README.md`, "Known gaps"
section: _"No chaos/fault-injection testing... this script is a functional
load test only"_). This document and its accompanying tests close that gap
for the three claims that are actually load-bearing:

1. **"Site Gateway keeps working when cloud-api is unreachable."** The real
   HTTP routes `apps/pos-web` calls (`POST /orders`, `POST /orders/:id/
items`, `POST /orders/:id/send-to-kitchen`, `POST /orders/:id/payments`
   — see `apps/site-gateway/src/components/orders/order-routes.ts`) must
   accept requests and durably persist them to local SQLite with zero
   dependency on cloud-api ever being reachable.
2. **"The outbox drains on reconnect, and redelivery is idempotent."**
   `OutboxWorker` (`apps/site-gateway/src/components/outbox-worker.ts`)
   retries failed deliveries with backoff; when a delivery fails _partway_
   (timeout mid-request, connection reset, 5xx) and is retried, the
   business effect on the receiving end must be applied **exactly once**,
   never zero, never twice — this is the entire point of the
   `X-Idempotency-Key` header it sends (`message.id`) and of cloud-api's
   `sync_inbox_events` unique `(tenant_id, event_id)` constraint
   (`apps/cloud-api/src/modules/sync/sync.service.ts`).
3. **"A restaurant cannot be double-charged or double-ticketed by a retry."**
   The practical business consequence of claim 2 — no duplicate order, no
   duplicate kitchen ticket, no duplicate cash payment — is what actually
   matters to a restaurant owner, not the abstract idempotency mechanism.

---

## 2. What actually runs and passes in THIS sandbox — real command output

### 2.1 `apps/site-gateway/src/components/orders/chaos-wan-partition.test.ts` (new)

Real `Fastify` instance (`Fastify()`, no mocking of the HTTP layer), real
`better-sqlite3` `:memory:` database with real migrations run
(`runMigrations`), real `fastify.inject()` calls through the exact route
handlers `apps/pos-web`'s `gatewayClient` calls. `OutboxWorker` is pointed
at `http://127.0.0.1:65533/...` — a real closed TCP port on loopback, not a
mocked `fetch` — using the real global `fetch`. Drives the full
create-order → add-item → send-to-kitchen → cash-payment lifecycle,
asserts real 201/200 responses and real rows in `local_orders`,
`local_order_items`, `local_payments`, then calls `outboxWorker.pollOnce()`
against the real unreachable port and asserts a real `ECONNREFUSED`-class
failure is handled per the design (row kept, `retry_count` incremented,
nothing marked delivered, nothing crashes). Also asserts the cash-only
enforcement (`POST .../payments` with `methodType: 'card'` → 400, not a
silent no-op).

### 2.2 `apps/site-gateway/src/components/chaos-outbox-redelivery.test.ts` (new)

A real `node:http` server bound to a real loopback port stands in for
cloud-api's `POST /sync/events`, exercising real TCP failure modes against
the real `OutboxWorker` + real `fetch` (no mocked `fetch` anywhere in this
file): a request that **times out** (server never responds, forcing
`OutboxWorker`'s real `AbortSignal.timeout` to fire), a request that gets a
**real `ECONNRESET`** (`req.socket.destroy()`), and a request that gets a
**real HTTP 500**. The fake server implements the same
`X-Idempotency-Key`-keyed dedup boundary cloud-api's real `SyncService`
implements, and counts how many times it _applied the effect_ versus how
many raw HTTP attempts it received per key. Three scenarios: timeout →
reset → success (single event), 500 → success plus a forced stray
redelivery afterward (proving a redelivery of an already-processed row is
still a true no-op), and two independently-flaky events interleaved
(proving idempotency keys don't cross-contaminate).

### 2.3 Real run, this session

```
$ cd apps/site-gateway && npx vitest run
 Test Files  12 passed (12)
      Tests  109 passed (109)
```

(109 includes the pre-existing 104 plus the 5 new chaos tests: 2 in
`chaos-wan-partition.test.ts`, 3 in `chaos-outbox-redelivery.test.ts`.)

```
$ cd apps/site-gateway && npx tsc --noEmit
(no output — clean)
```

```
$ cd apps/cloud-api && npx jest sync.service.spec.ts
Test Suites: 1 passed, 1 total
Tests:       17 passed, 17 total
```

This last one is **pre-existing** coverage (not written in this session) —
listed here because it's the cloud-side half of claim 2/3: `SyncService`'s
own idempotency logic (mocked `db`/`OrderService`/`PaymentService`, not a
real Postgres) already has thorough "ingesting the same client id twice
results in exactly one real effect" tests for all four offline event types
(`order.created.offline`, `order.item_added.offline`,
`order.sent_to_kitchen.offline`, `order.payment_recorded.offline`). The new
Gateway-side tests in §2.1/§2.2 are what's new: proof that the _retry
engine that decides when and how to redeliver_ behaves correctly against
real flaky HTTP, not just proof that the receiving side's dedup logic is
correct in isolation.

### 2.4 What these tests deliberately do NOT claim

- They do not start a second real process for `apps/pos-web` or a real
  `apps/cloud-api` and route traffic between real, separately-deployed
  services over an actual LAN/WAN link with real latency or packet loss.
  Everything runs in one Node process per test file.
- The "unreachable" condition in §2.1 is a closed TCP port (immediate
  `ECONNREFUSED`), which is a real but different failure mode from a
  silently-dropped WAN link (which times out rather than refuses
  instantly) — §2.2's `timeout` scenario covers the latter, but still
  within one process, not across a real network boundary.
- `apps/cloud-api`'s real `SyncService.ingestEvent` is not invoked by
  either new test — the fake server in §2.2 re-implements its dedup
  _contract_ (same header, same semantics) to test the Gateway's retry
  behavior in isolation, deliberately, so this doesn't require a live
  Postgres. §2.3's pre-existing `sync.service.spec.ts` is the real
  `SyncService` code, but against a mocked `db`/services, not real
  Postgres either.
- No real Postgres, no real k8s, no real toxiproxy/`tc netem`, no
  multi-day soak, no concurrent-multi-gateway race testing.

---

## 3. Gaps these tests leave, ranked by how much they'd change the verdict

1. **Real cloud-api + real Postgres, killed/partitioned mid-request.**
   `sync_inbox_events`'s unique constraint is the actual dedup boundary in
   production — it has never been exercised under a real concurrent
   redelivery race (two `OutboxWorker` retries landing at Postgres within
   the same transaction window) in this sandbox. This is the single
   biggest remaining gap; see §4.1.
2. **Real WAN characteristics** (variable latency, packet loss, MTU
   issues, DNS failures) as opposed to "closed port" / "in-process fake
   server with scripted failures." See §4.2.
3. **Multi-Gateway / multi-device conflict scenarios** during an outage —
   explicitly out of scope per the spec's own "Deferred" section
   (§8: "Multi-device local order visibility... no Gateway-local order
   list/broadcast in this slice") — not a chaos-testing gap, a genuine
   product gap the spec already owns.
4. **Cloud-worker (BullMQ) fault injection** — this document and its tests
   cover the Gateway ↔ cloud-api sync path only. `apps/cloud-worker`
   (Redis-backed job queue) has zero chaos coverage, real or designed,
   as of this session.

---

## 4. Designed-but-unexecutable-here procedures for a real environment

### 4.1 Real network partition (cloud-api ↔ Site Gateway) via toxiproxy or `tc netem`

**Precondition:** a real deployed stack — `docker compose up` (or
equivalent) with real cloud-api, real Postgres, at least one real Site
Gateway process, per `docs/runbooks/production-deployment.md`. Not
possible in this sandbox (no Docker daemon — same gap
`infrastructure/load-testing/README.md` documents).

**Option A — toxiproxy** (preferred for CI: scriptable, precise, HTTP API):

```bash
# Insert toxiproxy between the Gateway's OutboxWorker and cloud-api's
# real ingress. Point SYNC_ENDPOINT_URL (Site Gateway config) at the
# toxiproxy listener instead of cloud-api directly.
toxiproxy-cli create cloud-api-sync \
  --listen 0.0.0.0:26379 --upstream cloud-api:3000

# Simulate a WAN partition: 100% packet loss for 60s.
toxiproxy-cli toxic add cloud-api-sync \
  --type timeout --attributes timeout=0 --toxicity 1.0

# ... drive real order-create/add-item/send/payment traffic against the
# real Site Gateway during the outage window (k6, or apps/pos-web itself
# against a real Gateway) ...

# Remove the toxic to simulate reconnect.
toxiproxy-cli toxic remove cloud-api-sync --toxicName timeout_downstream

# Verify: GET /metrics on the Gateway (outbox_pending_count gauge, see
# apps/site-gateway/src/components/metrics.service.ts) should show the
# backlog drain to zero within a few poll intervals of reconnect, and a
# `SELECT COUNT(*) FROM orders WHERE id IN (<the client ids used>)`
# against the real Postgres should show each real order exactly once —
# this is the assertion the mocked/faked versions in §2 approximate.
```

**Option B — `tc netem`** (closer to a real WAN, more OS-level, good for a
single-host reproduction without extra infra):

```bash
# On the host/container running the Site Gateway, add latency + loss to
# egress traffic destined for cloud-api's real IP:
tc qdisc add dev eth0 root netem loss 100% delay 200ms

# ... drive traffic, observe outbox_pending_count climb ...

tc qdisc del dev eth0 root netem
# ... observe drain, verify no duplicates in Postgres as above.
```

**Pass/fail bar:** (a) zero order-create/add-item/send/payment requests
to the _Gateway itself_ fail or hang during the outage window (this is
what §2.1 proves in-process; the real-environment version proves it holds
under _actual_ dropped packets, not a closed port); (b) once the toxic/
netem rule is removed, `outbox_pending_count` reaches 0 within
`(pending_rows × pollIntervalMs)` plus one backoff cycle; (c) a direct
Postgres query confirms exactly one row per client-generated id for every
order/item/payment created during the outage — zero duplicates, zero
losses.

### 4.2 Real Postgres failover / connection-pool exhaustion mid-sync

**Precondition:** a real Postgres instance with a replica (or a real
managed-Postgres failover mechanism), real `apps/cloud-api` pointed at it
via `DATABASE_URL`.

```bash
# Simulate a primary failover while OutboxWorker retries are in flight:
docker exec pos-postgres-primary pg_ctl stop -m immediate
# (or, for a managed service, trigger its real failover API)

# Drive Gateway sync traffic through the failover window, then verify:
psql "$DATABASE_URL" -c \
  "SELECT event_id, COUNT(*) FROM sync_inbox_events GROUP BY event_id HAVING COUNT(*) > 1;"
# Expect zero rows -- the unique (tenant_id, event_id) constraint should
# make this structurally impossible, but this is the first time it would
# be checked against a real failover event rather than a mocked db.insert
# (see sync.service.spec.ts's own limitation, §2.3 above).
```

**Pass/fail bar:** zero duplicate `(tenant_id, event_id)` rows, zero
duplicate `orders`/`order_items`/`payments` rows for any client-generated
id in flight during the failover, and `apps/cloud-api`'s `/health/ready`
(see `docs/runbooks/incident-cloud-api-outage.md` §1.1) correctly reports
`degraded` while failover is in progress.

### 4.3 Real process/pod kill (Site Gateway itself, mid-transaction)

**Precondition:** a real deployment (the `UgostiteljskiPOS-Gateway` Windows
service installed by Setup.exe, see `apps/site-gateway/README.md`
"Instalacioni program (Windows)", or a real container/pod).

```bash
# Mid-flow (order created, item added, about to send-to-kitchen), kill
# the Gateway process hard:
taskkill /F /PID <node-pid>             # Windows service deployment: the PID of node.exe
                                        # (not UgostiteljskiPOS-Gateway.exe, the WinSW wrapper)
# or: kubectl delete pod <gateway-pod> --grace-period=0 --force

# On Windows the service restarts itself after about 5 s (sc failure recovery;
# not yet verified on a real machine, see M5 in
# docs/runbooks/gateway-setup-manual-checklist.md). Do not restart it by hand.
# Once /live answers again, verify via GET /orders/:id/local that the order and
# item survived (better-sqlite3's WAL/journal durability — this is what
# local-order.service.test.ts's "leaves no row if the write fails
# (transactional)" tests already prove for an in-process failure; this
# procedure is the same claim under a real OS-level kill instead).
```

**Pass/fail bar:** every write that had committed (returned 2xx to the
caller) before the kill is present after restart; nothing is duplicated;
the outbox resumes draining automatically with no manual intervention
(same automatic-recovery claim `docs/runbooks/incident-cloud-api-outage.md`
§3.3 documents for the cloud-down direction).

---

## 5. Cross-references

- `docs/superpowers/specs/2026-08-18-offline-order-creation.md` — the
  resilience claims under test here, and their honest "Deferred" boundary.
- `infrastructure/load-testing/README.md` /
  `infrastructure/load-testing/pos-critical-path.js` — the happy-path load
  test this document's introduction explicitly distinguishes itself from.
- `docs/runbooks/incident-cloud-api-outage.md` — operator-facing runbook
  for a real cloud outage; §2 of that document is the plain-language
  version of the claims this document's tests prove in code.
- `docs/runbooks/incident-gateway-offline.md` — the inverse vantage point
  (one Gateway unreachable from cloud's side).
- `docs/runbooks/production-deployment.md` — this repo's honesty-first
  convention re: "written" vs. "verified," which this document follows.
- `apps/site-gateway/src/components/outbox-worker.ts` /
  `outbox-worker.test.ts` — the pre-existing mocked-`fetch` WAN-outage
  test this document's §2.2 extends with a real HTTP server.
- `apps/cloud-api/src/modules/sync/sync.service.ts` /
  `sync.service.spec.ts` — the cloud-side idempotency boundary (mocked
  `db`, real dispatch logic) referenced throughout §2.3.

**Note on `docs/runbooks/incident-cloud-api-outage.md`'s currency:** that
runbook's §2 ("What still works... NOT functional locally") previously
described add-item/send-to-kitchen/payment as still cloud-direct — true
only through offline-order-creation slice 1. It has since been updated (in
a separate documentation pass, not as part of this chaos-testing work) to
reflect slices 2 and 3 (offline add-item/send-to-kitchen/cash-payment —
see that spec's §8/§10): order create, add-item, send-to-kitchen, and cash
payment are now all local-first, and only card/terminal payments,
cash-shift open/close, and first-time catalog/location resolution remain
genuinely cloud-direct. `docs/runbooks/incident-gateway-offline.md` §2 was
corrected the same way in the same pass.
