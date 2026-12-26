# Fiscalization: what is missing before the first restaurant issues real receipts

Status of 2026-12-18. Built from a read-only review of the code and docs (`fiscal-flows.md`,
`fiscal-flows-deploy.md`, the fiscalization design spec, the `@platform/fiscal-rs` package SPEC).
Every line says whether the repository proves it or whether it is unknown. Unknown means the
owner, the accountant or the Tax Administration (Poreska uprava) has to answer; nothing here is
guessed. Nothing below has been run against a real device.

**Hard rule until every "owner" and "device test" line is done:** `FISCAL_PROVIDER=http` stays
off in a real restaurant. A receipt issued by an untested provider can be legally invalid
(`docs/runbooks/production-deployment.md`, fiscal section). Staging uses the mock provider; it
proves wiring and rules, not the PFR.

## What exists

- A gateway fiscal flow with a mock provider and an HTTP provider that wraps `PfrHttpProvider`
  from `@platform/fiscal-rs` 0.1.2 (`apps/site-gateway/src/components/fiscal/http-provider.ts`).
- Sale, storno, copy, advance, offline retry queue (5 tries, backoff from 3 s), error mapping and
  cloud mirror for analytics. Storno above a per-location threshold needs supervisor approval; the
  threshold is set in the cloud and pulled by the gateway.
- All of it is proven against fixtures (`pfr-v1.json`) and the mock, never against a device.
- Update of 2026-12-20: a demo gateway never reaches a real provider. The gateway asks the cloud
  for demo or live, only an HTTP 200 answer decides, and an unknown answer holds the document
  instead of sending it (PR #188, with the cloud's provider-mode route). **Rollout order: cloud
  first, gateway second**, otherwise every `http` location holds its documents until the route
  exists. The staging check of storno approval and of closing a table without payment (waiter
  refused, manager with a reason allowed) has not been done by a person on a till yet.
- Split bills: one receipt with several payment types already works. A receipt per guest is not
  built and waits for the accountant (question 6 in the Admin Panel's accountant list); see
  `docs/superpowers/specs/2026-12-20-b3-split-by-item-fiscal-draft.md`.
- Devices without a location: none on staging (0 of 37 on 2026-12-20). Production was not checked.
- Update of 2026-12-22 (licence lock and fiscalization), proven by tests in the repository, never on
  a device:
  - A hard-locked gateway still issues the receipt for a sale accepted before the lock began (paid in
    full, invoice total equal to the order total, order not cancelled), and refuses every new
    document (PR #278). The decision is in `FiscalizationService`, not in the route table.
  - When the gateway cannot read its lock state, it answers 503 `LockStateUnknown` (not the final 423) and the till retries up to 3 times, `retryAfter` seconds apart (PRs #329, #340, #332, and the
    till progress/cancel PR). A network error with no answer is never repeated.
  - Known limits, written in the code: a licence that expires while the lock read keeps failing can be
    read as unlocked for up to 10 minutes; the lock deadline uses the trusted clock (PR #347, cloud
    anchor plus monotonic time), which can run behind a wrong wall clock.
  - A sale paid but left without a fiscal document has no trace in the till today. A queue
    ("waits for fiscalization") is designed in `docs/fiscal-pending-queue.md`, not built.
  - Split by item is designed (`docs/superpowers/specs/2026-12-22-split-by-item-design.md`), not
    built; both variants wait for the accountant.

## Owner (decisions and things only the owner can obtain)

| Item                                                                                       | State                                                                   | Evidence                                                                                                 |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Choose the PFR product (L-PFR or V-PFR), where it runs, its address and port               | unknown                                                                 | design spec: hardware "not available in this environment"                                                |
| Registration of the restaurant and the device with the Tax Administration, PIB             | unknown whether started                                                 | design spec lines 3-9; production-deployment.md                                                          |
| Certified PFR and the API key issued for that device                                       | unknown who issues, where it is kept                                    | `http-provider.ts` reads the key from the env var named in `api_key_ref`                                 |
| Real tax labels and rates for this restaurant                                              | unknown                                                                 | the till sends one fixed label (`VITE_DEFAULT_TAX_LABEL`, default `Đ`) for every item                    |
| Whether the Tax Administration asks for an archive of the device journal, and for how long | unknown                                                                 | gateway keeps SQLite snapshots (default every 6 h, 14 kept, same disk); the device journal is not stored |
| EUR cash handling                                                                          | waiting for the accountant                                              | no EUR concept in the fiscal code                                                                        |
| Whether e-invoicing (SEF) applies to this restaurant                                       | unknown, the repository has no SEF code and the review found no mention | ask the accountant; do not assume it is part of the till receipt flow                                    |
| Z/X daily or periodic reports: required or not                                             | unknown                                                                 | no Z/X code exists; only cloud analytics of the mirror                                                   |

## Us (development work, in the order it should happen)

1. **Test against a real or vendor-supplied PFR in a test environment.** Needs the device or
   sandbox from the owner first. Covers sale, storno, copy, advance, offline retry, error answers.
2. **Storno referent document date.** Format `referentDocumentDT` is only proven by fixtures
   (`2026-11-02T10:15:30.000+01:00`). Copy storno, advance storno and tax item units are equally
   unproven (`fiscal-flows-deploy.md` known limits).
3. **Retry rules.** 408 and 429 are treated as terminal, they should be retried. Confirm against
   the device before changing the table in the package.
4. **Tax label mapping.** Replace the single label with a mapping from article group to label once
   the owner has the real labels. Cyrillic `Ђ` waits for certification.
5. **Secrets.** Decide where the API key lives in production (secret store, not `.env` on disk) and
   document rotation.
6. **Journal and receipt content.** Only the invoice image/HTML from the device is printed and the
   `journal` field is dropped. Confirm that is acceptable once the archive question is answered.
7. **Replay protection.** The supervisor approval nonce is held in memory; a gateway restart inside
   its 2-minute window allows a replay. Decide whether that is acceptable or persist it.
8. **Advance without a server check.** The gateway does not check the advance permission, only the
   till hides the button.
9. **Backup of the fiscal data.** Move gateway snapshots off the gateway disk.
10. **End to end.** The cloud mirror was checked from fixtures, not with a real gateway. A new
    gateway against an old cloud is untested. Two cloud-worker tests failed in an earlier review
    and were not investigated.
11. **Z/X reports** only if the owner confirms they are required.
12. **Paid sale without a fiscal document.** Build the queue in `docs/fiscal-pending-queue.md` only
    after the accountant answers questions 12 and 13 (is `optional` mode allowed, how late may a
    receipt be issued). Until then `required` mode blocks the till and `optional` mode shows a warning
    only.
13. **Till behaviour on 423 and 503.** 423 is final and the cashier sees the existing blocked or
    unknown message; 503 is retried. Check both on a real till against the staging gateway, with the
    cloud unreachable at start (503) and with an expired licence (423).
14. **Clock source on a real box.** The anchor is dropped after 7 days offline and the monotonic clock
    may not count sleep on every OS. Check on the target hardware that a suspended box does not drift
    the lock deadline; the gateway admin page does not show the clock status yet.
15. **Persisted supervisor nonce, advance permission and snapshot backup** (items 7 to 9 above) stay
    open and are unchanged by this work.

## Order of work

Owner answers first (device, registration, key, tax labels, archive, SEF), then step 1 and 2 on a
real device, then 3 to 5, and only then a pilot in one restaurant with `provider=http` switched on
by the owner, not by a deploy.

## Not covered here

- Anything about SEF, VAT returns or the legal wording of receipts beyond what the repository
  already states. Those need the accountant, not the code.
- Staging checks of storno approval: see `storno-approval-staging-checklist.md`.
