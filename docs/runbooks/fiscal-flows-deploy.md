# Runbook: deploying the fiscal flows (mirror, refund, copy, advance, cash-out key)

Applies to the change set on `fiscal-followup`: cloud migrations 0050 to 0053, gateway schema v25,
till screens "Nedavni računi". What the code does is in `docs/architecture/fiscal-flows.md`.
Nothing here has been run against production or against a real PFR.

## 1. Order

1. **Cloud (cloud-api) first.** It applies migrations 0050, 0051, 0052, 0053 when it starts. All
   four are additive: new table, new nullable columns, new catalog rows, new indexes, every
   statement guarded with `IF NOT EXISTS` / `ON CONFLICT DO NOTHING`.
   - 0050 `delivery_venue_unique` is not fiscal; it rides along because the journal is dense.
     Check it is committed once on `master` (it was an uncommitted file in the main checkout and
     is byte-identical in this line of branches).
   - 0052 grants `pos.fiscal.copy` to roles holding `payments.create` on existing tenants.
   - 0053 adds `cash_movements.tenant_id`, `idempotency_key`, a CHECK and a unique index.
2. **Gateway (site-gateway) second.** It migrates its local SQLite schema v24 to v25 at boot
   (adds the nullable `payments` column). Old rows stay `NULL` = unknown tender. Restart per
   restaurant, one location first (`docs/runbooks/staged-rollout-canary.md`).
3. **Tills (pos-web) last**, after the gateway of that location is on v25. The gateway serves the
   till bundle at `/kasa/`, so a gateway update normally ships the till too.

## 2. Mixed versions

| Combination                     | What happens                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Old till, new cloud             | Works. The idempotency key is optional; the old till keeps its note-marker dedupe. It has no "Nedavni računi" screen.                                                                                                                                                                                                             |
| New till, old cloud             | Refund, copy and advance work, but every cash payout of a storno fails with 400 (cloud-api uses `forbidNonWhitelisted`, so `idempotencyKey` is an unknown property). The till says "Povraćaj novca nije evidentiran", which is honest, but a cashier cannot book the cash-out until the cloud is updated. Deploy the cloud first. |
| New gateway, old cloud          | Not tested. Outbox events carry the extra `payments` field; an old cloud has no mirror table for them and the events are not applied to a mirror. Do not rely on mirror data until the cloud is on 0051.                                                                                                                          |
| Old gateway (pre-v25), new till | List rows have no `payments`, so every document is "unknown tender": the till offers the cash payout only after an explicit confirm. Refund/copy need the new gateway routes; against a gateway without them the till shows the call as not issued or unknown.                                                                    |
| New gateway, old till           | Works; additive.                                                                                                                                                                                                                                                                                                                  |

## 3. Granting the new permissions

After deploy only owner and admin can storno or issue an advance; copy is already on every role
with `payments.create`. To give a role a key, use the API as an owner/admin (needs `tenancy.roles.manage`; the admin-web staff page only assigns
roles to employees, it does not edit a role's permission list):

```
POST /api/v1/roles/<roleId>/permissions   { "permissionKey": "pos.payments.refund" }
DELETE /api/v1/roles/<roleId>/permissions/pos.payments.refund
```

Keys: `pos.payments.refund` (storno), `pos.fiscal.copy` (copy), `pos.fiscal.advance` (advance).
The employee must sign in on the till again (or wait for the assertion to expire, up to 12 h):
the permission list is baked into the cloud-signed assertion at login. A role that was just
granted `pos.payments.refund` and still gets `PERMISSION_DENIED` is almost always this.

## 4. Verifying on staging (NAS)

Staging is the NAS stack at 192.168.1.199 (`infrastructure/nas/README.md`). Other sessions deploy
there, so:

1. **Quiet check first.** Look for a running deploy: `deploy.sh` holds the lock directory
   `/volume1/ci/pos/deploy.lock` (a lock older than 2 h is treated as dead). Ask in the session
   list whether anyone else is deploying or running tests on `pos-builder-claude`. If a deploy
   or test run is active, wait. Never run two deploys.
2. Commit the change; the commit must be pushed and have a green GitHub Actions run "CI". Then:
   `infrastructure/nas/deploy.sh <ref>` (use `DRY_RUN=1` first to read the plan). Do not use
   `SKIP_CI_GATE=1` to get past a red run.
3. `deploy.sh` takes a database backup before cloud-api migrates. Never stop or restart
   containers by hand (Container Manager mails the owner on every stop; the NAS conventions say
   nothing may exit).
4. Check, in this order:
   - `GET http://192.168.1.199:13000/api/v1/health/build-info` shows the new commit.
   - Table `fiscal_documents` exists and migration journal count is 54 (idx 0..53).
   - Gateway `/admin` is up and reports schema v25.
   - Till `http://192.168.1.199:13100/kasa/`: sign in as a role with the keys, open "Nedavni
     računi", issue a sale on the mock provider, then Kopija, then Storno, then the cash payout;
     tap the payout button twice and confirm one `refund` movement.
   - `GET /analytics/fiscal/summary?locationId=...&from=...&to=...` shows the mirrored documents.
     Staging uses the mock fiscal provider, so this proves wiring, not the PFR.

## 5. Rollback

- **Irreversible: the migrations.** 0050 to 0053 only add things; there are no down migrations
  and editing an applied migration changes its hash. Rolling the cloud image back leaves the new
  table and columns in place, unused and harmless: old code never reads them, and the unique
  index on `(tenant_id, idempotency_key)` ignores keyless rows. Do not drop them by hand.
- Cloud image back: possible (see `docs/runbooks/incident-bad-release-rollback.md`). Effects: the
  mirror stops filling (gateway events are then only kept as audit and the gateway retries them
  from its outbox), and a new till loses its cash payout (400, see section 2). Missed mirror
  events can be replayed from the gateway outbox; no backfill job exists.
- Gateway back: SQLite v25 is not downgraded; the extra nullable column is ignored by old code.
  Verify the old build starts against a v25 file before relying on this (not tested).
- Tills back: no data change; the old till works on the new cloud and gateway.
- Fiscal documents already issued (storno, copy, advance) are legal records at the PFR and
  cannot be undone by any rollback. A wrong storno needs a new, correct document.
- Permissions granted by 0052 stay granted after a rollback.

## 6. Not verified

- No real PFR was used. Unproven against a real device: referent date format of a storno,
  Copy of a Refund, storno of an Advance, tax item amount units in the mirror.
- No real gateway process talking to a real cloud-api over HTTP. The cloud-side contract is
  checked from fixtures that follow the gateway's code (`fiscal-gateway-contract.spec.ts`).
- The real-concurrency tests (single-winner claim, idempotency race) run only on the Postgres
  tier; the 0053 key race was reviewed, not run by the reviewer.
- Playwright uses mocked backends.
- cloud-worker had 2 failing tests in `CrashReportPruneWorker.test.ts` at integration time; no
  cloud-worker file differs from `master`; not investigated.

## 7. Known limitations

- **Supervisor approval of Storno** (migration 0054, gateway schema v26): see
  `docs/architecture/fiscal-flows.md` section 6. Voids (payment and item) are NOT covered; they
  stay gated by the employee assertion alone. The approval needs the cloud once per storno, so
  with the WAN down a storno above the threshold is refused (by design, no offline bypass).
  The threshold is set per location through the gateway's `POST /fiscal/profiles`
  (`stornoApprovalThresholdMinor`, minor units, default 0 = every storno); there is no admin-web
  field for it yet. Deploy order: cloud (0054) first, then gateway, then tills; a new till on an
  old gateway keeps the old flow, an old till on a new gateway cannot storno above the threshold
  (the gateway answers 403 APPROVAL_REQUIRED).
- Cashier on a gateway document is an employee id, not a name.
- The recent list shows the last 50 documents of the location (max 100 per call); older bills
  are not reachable from the till.
- Advance is not assertion-gated at the gateway; only the till hides it without the key.
  Nobody but owner/admin holds `pos.fiscal.advance` until it is granted.
- A pre-v25 document has unknown tender: its cash payout needs an explicit confirm. A storno of
  such an original gets its tender from the stored request, so the two can differ.
- A mixed (cash + card) storno: the cash part is not paid out automatically; the till tells the
  cashier to settle it outside the drawer.
- The cash-out replay returns the original movement even if it sits in another shift or location
  of the same tenant, and does not compare the employee. The key embeds a unique storno id, so
  accidental collision is not possible.
- Payout amount is the full stored document total for cash-only documents; the till does not
  check that the Cash lines sum to the total (the gateway checks this at issue).
- Fiscal list reads do not require an employee assertion.
- Mirror only records `succeeded` and `failed_terminal`; pending and retrying documents are
  visible only on the gateway.
