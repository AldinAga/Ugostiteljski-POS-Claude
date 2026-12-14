# Staging checklist: storno with supervisor approval

For after the deploy of master (cloud 0054, gateway schema v26, tills). Nothing here has been
run. Staging uses the mock fiscal provider, so this proves wiring and rules, not the PFR.
Deploy itself: `docs/runbooks/fiscal-flows-deploy.md` section 4 (quiet check, `deploy.sh`, never
stop containers by hand).

Links (staging NAS, plain HTTP):

- Till: http://192.168.1.199:13100/kasa/
- Gateway admin: http://192.168.1.199:13100/admin
- Upravljanje lokalom (back office): http://192.168.1.199:13001
- Build info: http://192.168.1.199:13000/api/v1/health/build-info
- Health: http://192.168.1.199:13000/api/v1/health/live

## 0. Before testing

- [ ] build-info shows the merged commit of master.
- [ ] Migration journal has 55 entries (idx 0..54); `fiscal_documents.approved_by_employee_id` exists.
- [ ] Gateway reports schema v26.
- [ ] Three test employees exist with PINs: a cashier (has `pos.payments.refund`, not
      `pos.payments.refund.approve`), a supervisor (holds `settings.manage`, therefore the approve key),
      and a second cashier without the refund key.
- [ ] Cashiers signed in again after any role change (the permission list is baked into the
      signed assertion at login).
- [ ] Threshold set for the test location: `POST /fiscal/profiles` with `stornoApprovalThresholdMinor`
      (minor units, e.g. `100000` = 1.000,00 RSD). Default 0 means every storno needs approval.

## 1. Below or equal to the threshold (no approval)

- [ ] Issue a sale of 500,00 RSD on the mock provider.
- [ ] "Nedavni računi" > Storno. The dialog shows no "PIN supervizora" field.
- [ ] Storno succeeds, a fiscal storno receipt is created and linked to the original.
- [ ] Total exactly equal to the threshold also needs no approval (edge).

## 2. Above the threshold (approval required)

- [ ] Issue a sale of 2.000,00 RSD. Open Storno: the "PIN supervizora" field is shown.
- [ ] Empty PIN: refused, message asks for the supervisor PIN, no fiscal document created.
- [ ] Wrong PIN: refused (APPROVAL_INVALID), nothing issued.
- [ ] PIN of an employee without `pos.payments.refund.approve`: refused.
- [ ] Supervisor PIN: storno issued; the mirrored row in the cloud carries the approver
      (`approved_by_employee_id`), the cashier stays the cashier.
- [ ] Supervisor approving their own storno works (owner decision 2026-12-09); the approver is recorded.
- [ ] Same approval cannot be reused for a second storno (single-use, bound to the document).

## 3. Fiscal storno receipt

- [ ] Receipt type is refund, referent document is the original, amounts equal the original,
      tender matches the original (cash payout offered only for cash).
- [ ] Cash payout booked once; tap the payout button twice and confirm a single `refund` movement.
- [ ] Storno of the same original a second time is refused.
- [ ] Analytics `GET /analytics/fiscal/summary?locationId=...&from=...&to=...` shows both documents.

## 4. Failure behaviour

- [ ] Cloud unreachable (block gateway to cloud on staging only by the usual test method, never by
      stopping containers): storno above threshold is refused with "Odobrenje supervizora nije
      moguće bez veze sa oblakom."; below threshold still works.
- [ ] Cashier without `pos.payments.refund` cannot open Storno at all.
- [ ] Old till on the new gateway: above threshold the gateway answers 403 APPROVAL_REQUIRED.

## 5. Not covered / known

- Voids are out of scope (stay on the employee assertion).
- Nonce store is in memory: a gateway restart within the 2-minute window allows replay.
- No admin-web field for the threshold yet (API only).
- No real PFR: referent date format of a storno is unproven against a real device.
