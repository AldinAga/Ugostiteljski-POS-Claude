# Local / Cloud Data Ownership

**Faza:** 0 — Technical Bootstrap & Architecture
**Status:** Dokumentovano, baseline

---

## 1. Principi

- **Konflikti se rešavaju ownership pravilima, ne generičkim merge engine-om.**
- Dve strane ne smeju proizvoljno menjati isti authoritative field.
- Ne koristi se `last write wins` za finansijske transakcije.
- Finansijska istorija se append-uje, ne prepisuje.
- Cloud dashboard pokazuje `last synced at` kada lokacija nije online.

---

## 2. Data Ownership Matrix

| Domena / Entitet                            | Authoritative Owner                   | Sync pravilo                            | Napomena                                                                                                          |
| ------------------------------------------- | ------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **Orders / Order Items**                    | **Gateway (Location)**                | Gateway → Cloud (append-only)           | Lokalni POS radi offline; cloud ne sme prepisivati order stanje                                                   |
| **Order Status History**                    | **Gateway**                           | Gateway → Cloud                         | Lifecycle statusi                                                                                                 |
| **Production Tickets / KDS State**          | **Gateway (Location)**                | Gateway → Cloud (read-only projekcija)  | Realtime je delta transport; cloud vidi projekciju                                                                |
| **Payments / Cash Movements**               | **Gateway (Location)**                | Gateway → Cloud (append-only)           | Idempotentnost kritična; cloud ne kreira payment                                                                  |
| **Cash Sessions**                           | **Gateway (Location)**                | Gateway → Cloud                         | Otvaranje/zatvaranje smene lokalno                                                                                |
| **Discounts / Voids / Refunds**             | **Gateway (Location)**                | Gateway → Cloud                         | Sa audit razlogom                                                                                                 |
| **Stock Movements (Ledger)**                | **Gateway (Location)**                | Gateway → Cloud (append-only)           | Stock ledger je lokalni; cloud agregira                                                                           |
| **Stock Reservations**                      | **Gateway (Location)**                | Gateway → Cloud (eventual)              | Lokalna rezervacija pri slanju u pripremu                                                                         |
| **Stock Balances**                          | **Gateway (Location)**                | Gateway → Cloud (snapshot / projekcija) | Cache/projekcija, ne source-of-truth                                                                              |
| **Stocktakes / Inventory Corrections**      | **Gateway (Location)**                | Gateway → Cloud                         | Inventura je lokalna operacija                                                                                    |
| **Waste Records / Transfers**               | **Gateway (Location)**                | Gateway → Cloud                         |                                                                                                                   |
| **Procurement (PO / Goods Receipt)**        | **Gateway (Location)**                | Gateway → Cloud                         | Prijem robe povećava lager lokalno                                                                                |
| **Fiscal Documents / Attempts**             | **Gateway (Location)**                | Gateway → Cloud                         | Fiskalizacija je lokalna kada je odobreno rešenje; cloud vidi rezultat (read-only mirror, vidi `fiscal-flows.md`) |
| **Fiscal Profiles**                         | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Konfiguracija profila ide centralno                                                                               |
| **Internal Receipts / Print Jobs**          | **Gateway (Location)**                | Gateway → Cloud (audit / reporting)     | Print queue je isključivo lokalna                                                                                 |
| **Recipes / Normativi**                     | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Verzionisane recepture; istorijska kalkulacija se čuva                                                            |
| **Products / Categories / Modifiers**       | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Katalog se menja centralno; lokalni snapshot                                                                      |
| **Price Lists / Tax Profiles**              | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Cena na stavci se snapshotuje                                                                                     |
| **Units / Unit Conversions**                | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         |                                                                                                                   |
| **Warehouses**                              | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         |                                                                                                                   |
| **Suppliers / Supplier Items**              | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         |                                                                                                                   |
| **Tenants / Legal Entities / Locations**    | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Root tenancy                                                                                                      |
| **Users / Employees / Roles / Permissions** | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | RBAC konfiguracija centralno                                                                                      |
| **Devices**                                 | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Device registry: Cloud vodi registar, Gateway ima lokalni cache                                                   |
| **Device Identity / Pairing**               | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Pairing kod se validira u cloud-u, identity se発行lokalno                                                         |
| **Module Registry**                         | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         | Modul ključevi su contract                                                                                        |
| **Entitlement Snapshots**                   | **Central Subscription Platform**     | Cloud → Gateway (signed entitlement)    | Cloud cache-ira, Gateway verifikuje potpis                                                                        |
| **Subscription Status / Billing**           | **Central Subscription Platform**     | Central → Cloud (webhooks)              | POS sistem ne vodi billing                                                                                        |
| **Module Access Resolution**                | **Gateway (Local evaluation)**        | Cloud → Gateway (policy rev)            | ModuleAccessResolver radi lokalno sa policy-jem                                                                   |
| **SubscriptionGuard**                       | **Gateway + Cloud**                   | Cloud → Gateway (entitlement rev)       | Guard radi na oba mesta                                                                                           |
| **Audit Logs**                              | **Gateway (Local) + Cloud (Central)** | Gateway → Cloud (append)                | Lokalni audit ide u cloud; cloud ima centralni audit                                                              |
| **Notifications**                           | **Cloud (Central)**                   | Cloud → Gateway (kada relevantno)       | Push/e-mail ide iz cloud-a; lokalni alerti radi u gateway-u                                                       |
| **Analytics / Reports**                     | **Cloud (Central)**                   | Cloud ← Gateway (aggregated)            | Cloud računa analitiku; ne prepisuje transakcije                                                                  |
| **Configuration / Feature Flags**           | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         |                                                                                                                   |
| **Integration Configs**                     | **Cloud (Central)**                   | Cloud → Gateway (revision sync)         |                                                                                                                   |

---

## 3. Pravila Sync Ownership (sekcija 27 iz Phase 0)

```text
Order operational state -> location/Gateway owns
Subscription entitlement -> Central Platform owns
```

- **Gateway owns**: sve operativne stanje koje se dešava u toku smene (orders, payments, stock movements, KDS, print, fiscal, cash).
- **Cloud owns**: katalog, cene, recepture, tenancy, users, devices, module registry, configuration, analytics, subscription policy.
- **Central Subscription Platform owns**: cijena, billing period, valid_from, valid_until, plan, feature entitlements.

Dve strane ne smeju prepisivati isto authoritative polje.

---

## 4. Conflict Resolution (sekcija 27 iz Phase 0)

- **Ne koristi se generički "last write wins"**.
- Konflikti se rešavaju **ownership pravilima**:
  - Ako Gateway ownsa → Gateway pobeđuje (primer: order status, payment, stock movement).
  - Ako Cloud ownsa → Cloud pobeđuje (primer: product price, recipe, entitlement policy).
- **Out-of-order revision se ne primenjuje** — vidi `sync-protocol.md`.
- **Idempotentnost** je obavezna za svaki consumer — vidi `sync-protocol.md`.

---

## 5. Revision Management

- Ne koristiti samo timestamp.
- Čuvati:
  ```text
  last_cloud_revision
  last_local_sequence_acked
  ```
- Revision se inkrementira centralno za svaku promenu koja ide ka Gateway-u.
- Gateway primenjuje revision u redosledu; starija revizija se odbija kada je novija već primenjena.
- Entitlement revision je posebna — kriptografski potpisana.

---

## 6. Offline Capability Matrix (sekcija 10 iz Phase 0)

```text
Create order                  YES (Gateway)
Send order to KDS             YES (Gateway)
Internal thermal print        YES (Gateway)
Local card/fiscal flow        DEPENDS ON PROVIDER
Owner Mobile realtime         NO (Cloud-first)
Cloud analytics               DELAYED
Remote entitlement update     DELAYED
Catalog changes               DELAYED (primenjuju se pri sledećem sync-u)
Price changes                 DELAYED
Device revoke                 DELAYED (primenjuje se pri sledećem inbox sync-u)
Module policy change          DELAYED
```

Po povratku WAN-a sync mora biti **automatski i idempotentan**.

---

## 7. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 9, 10, 24, 25, 26, 27, 64, 78
- `UGOSTITELJSKI_POS_MASTER_SPEC` — sekcija 18.1, 18.2
- ADR-0020 (Offline Architecture)
- Povezani dokumenti: `sync-protocol.md`, `entitlement-architecture.md`, `domain-boundaries.md`
