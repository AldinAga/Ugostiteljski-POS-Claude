# Runtime Processes List

**Faza:** 0 — Technical Bootstrap & Architecture
**Status:** Dokumentovano, baseline

---

## 1. Pregled svih runtime procesa

| Runtime               | Lokacija                            | Opis                                             | Daemon/Service             |
| --------------------- | ----------------------------------- | ------------------------------------------------ | -------------------------- |
| **Site Gateway**      | Lokal (Windows/Linux service)       | Lokalni autoritet za POS/KDS/print/fiscal/sync   | Da — OS service            |
| **Cloud API**         | Cloud (container)                   | REST + OpenAPI, tenant context, sync inbox       | Da — container             |
| **Cloud Worker**      | Cloud (container, zaseban)          | Background jobs, outbox shipping, reconciliation | Da — container             |
| **Admin Web**         | Cloud (Next.js, SSR/SSG)            | Backoffice za vlasnike/administratore            | Da — container / static    |
| **Owner Mobile**      | Uređaj vlasnika (React Native/Expo) | Upravljačka/analitička aplikacija                | Ne — user app              |
| **POS Web**           | Lokal (PWA na kiju)                 | Touchscreen POS za šank/konobare                 | Ne — PWA (može standalone) |
| **KDS Web**           | Lokal (PWA na kiju u kuhinji)       | Kitchen Display System                           | Ne — PWA (može standalone) |
| **Central Admin Web** | Cloud (Next.js, Phase 7)            | Interni admin panel, zasebna auth                | Da — container             |

---

## 2. Site Gateway — detaljan razbor procesa

Site Gateway je **jedan proces** (OS service) koji hostuje više logičkih komponenti. Interno može biti organizovan kao modularni monolit (NestJS/Fastify) sa jasnim modulima.

### 2.1 Logičke komponente unutar Gateway procesa

| Komponenta                       | Odgovornost                                                          | Dependencies                                    |
| -------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------- |
| **Local REST API**               | POS/KDS API endpoint-i                                               | SQLite, WebSocket                               |
| **WebSocket Server**             | Realtime POS ↔ KDS, device heartbeat                                 | SQLite (device registry)                        |
| **SQLite WAL DB**                | Lokalna transakcionalna baza                                         | —                                               |
| **Outbox Writer**                | Upis outbox događaja u istu transakciju                              | SQLite                                          |
| **Sync Worker (outbound)**       | Čita lokalni outbox → šalje Cloud API                                | SQLite outbox, Cloud API (TLS, per-device cred) |
| **Sync Worker (inbound)**        | Prima cloud inbox revizije → primenjuje lokalno                      | SQLite, inbox validacija                        |
| **Print Queue Manager**          | Persistentna print queue, retry, status                              | Printer adapteri                                |
| **Printer Adapter Registry**     | ESC/POS, USB, mreža, vendor-specific                                 | Print queue, printer discovery                  |
| **Local Fiscal Adapter**         | L-PFR adapter kada je odobreno                                       | L-PFR hardware/bezbednosni element              |
| **Entitlement Verifier**         | Signature verify, tenant verify, revision verify, valid_until verify | Javni ključ (trust store), cached entitlement   |
| **SubscriptionGuard (Local)**    | Blokira poslovne endpoint-e kada entitlement nije validan            | Entitlement Verifier                            |
| **ModuleAccessResolver (Local)** | Rešava module access na osnovu policy + entitlement                  | Policy iz inbox sync                            |
| **Device Registry (Local)**      | Cache device identity, pairing state, revoked flag                   | Cloud sync inbox                                |
| **Local Audit Writer**           | Append-only audit log u SQLite                                       | SQLite                                          |
| **Diagnostics / Health**         | `/live`, `/ready`, `/build-info`, health ekran                       | Svi pod-moduli                                  |
| **Update Integration Hook**      | Primena staged update, protocol version check                        | —                                               |

### 2.2 Gateway proces lifecycle

```text
Startup
├── Validacija config (fail-fast ako critical nedostaje)
├── SQLite WAL open / migrations
├── Učitaj cached entitlement + javni ključ(eve)
├── Proveri clock rollback (last_trusted_central_time)
├── Pokreni WebSocket server
├── Pokreni REST server
├── Pokreni print queue manager
├── Pokreni sync workers (inbound + outbound)
├── Registruj device heartbeat
└── Signaliziraj ready

Shutdown (graceful)
├── Zaustavi primanje novih zahteva
├── Sačekaj završetak u toku transakcija
├── Flush print queue
├── Zatvori SQLite
└── Exit
```

---

## 3. Cloud API — procesi

| Komponenta                  | Opis                                                              |
| --------------------------- | ----------------------------------------------------------------- |
| **REST Router**             | `/api/v1/...` sa tenant context, RBAC, SubscriptionGuard          |
| **WebSocket / SSE**         | Realtime za Web Admin, Owner Mobile (client-safe contract)        |
| **Sync Inbox Handler**      | Prima Gateway outbox → deduplikacija → PostgreSQL commit          |
| **Entitlement Distributor** | Vrati cached signed entitlement + javni ključ Gateway-u           |
| **Webhook Receiver**        | Central subscription webhooks → Cloud sync outbox → Gateway inbox |
| **OpenAPI Generator**       | Generiše spec na build-u                                          |
| **Health Endpoints**        | `/live`, `/ready`, `/build-info`                                  |

---

## 4. Cloud Worker — procesi

| Job / Queue                 | Opis                                                                             | Retry / Dead Letter                             |
| --------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------- |
| **Sync Outbox Shipper**     | Cloud outbox → Gateway inbox (entitlement, module policy, device revoke, config) | Exponential backoff, max attempts → DLQ + alert |
| **Notification Dispatcher** | Push / e-mail / SMS через adaptere                                               | Idempotent, retry                               |
| **Reconciliation Jobs**     | Fiscal reconciliation, payment reconciliation, stock reconciliation              | Scheduled, manual trigger                       |
| **Analytics Aggregator**    | (Kasnije) Periodične agregacije za reporting                                     | Scheduled                                       |
| **Entitlement Refresher**   | Poziva centralni sistem za novi entitlement snapshot                             | On webhook / scheduled                          |

Job metadata (sekcija 49 Phase 0):

```text
job_id
attempt
max_attempts
backoff
last_error
correlation_id
```

Posle maksimuma: `FAILED / DEAD LETTER` uz alert i replay proceduru.

---

## 5. POS Web (PWA) — procesi

| Komponenta                   | Opis                                                                   |
| ---------------------------- | ---------------------------------------------------------------------- |
| **UI Runtime**               | React + Vite PWA, kiosk mode                                           |
| **API Client**               | Generisan iz OpenAPI, zeigt na Gateway REST                            |
| **WebSocket Client**         | Realtime deltas od Gateway-a                                           |
| **Offline Cache**            | Service Worker za static assets; IndexedDB **nije** authoritative baza |
| **Module/Entitlement Shell** | Prikazuje dostupne module na osnovu lokalnog stanja (Gateway realtime) |
| **Error Boundary**           | UI error handling, offline indicator                                   |

---

## 6. KDS Web (PWA) — procesi

| Komponenta               | Opis                                         |
| ------------------------ | -------------------------------------------- |
| **UI Runtime**           | React + Vite PWA, fullscreen kiosk           |
| **WebSocket Client**     | Realtime production tickets od Gateway-a     |
| **Ticket State Machine** | Accepted → Preparing → Ready → Served/Bumped |
| **SLA Timer**            | Vreme čekanja, boje upozorenja               |
| **Offline Indicator**    | Status veze sa Gateway-om                    |
| **Sound/Alert**          | Novi ticket zvučni signal (opciono)          |

---

## 7. Admin Web (Next.js) — procesi

| Komponenta           | Opis                                                                      |
| -------------------- | ------------------------------------------------------------------------- |
| **SSR/SSG Pages**    | Dashboard, katalog, inventar, nabavka, reports, settings                  |
| **API Client**       | Generisan iz OpenAPI, zeigt na Cloud API                                  |
| **WebSocket Client** | Realtime za dashboard (Owner Mobile dela isti contract)                   |
| **Auth**             | Human identity, short-lived access token, rotating refresh, MFA za admine |

---

## 8. Owner Mobile (React Native/Expo) — procesi

| Komponenta              | Opis                                   |
| ----------------------- | -------------------------------------- |
| **App Runtime**         | React Native + Expo                    |
| **Secure Storage**      | Tokeni, entitlement cache (ne secrets) |
| **Push Notifications**  | Expo push / FCM / APNs                 |
| **Deep Linking**        | Notifikacija → specifičan ekran        |
| **API Client**          | Cloud API (REST + WS)                  |
| **Offline Cache**       | Poslednji poznati dashboard podaci     |
| **Entitlement Refresh** | Poziva Cloud API za refresh            |

---

## 9. Central Admin Web (Phase 7) — procesi

| Komponenta              | Opis                                               |
| ----------------------- | -------------------------------------------------- |
| **Separate Auth**       | Zasebna auth granica od restoranske administracije |
| **Fleet Health**        | Gateway/device/location health agregat             |
| **Remote Control**      | Config push, device revoke, update rollout         |
| **Support Diagnostics** | Bezbedan export support bundle-a                   |

---

## 10. Dependency Graf (summary)

```mermaid
flowchart TB
    subgraph Local["Lokacija"]
        GW["Site Gateway (1 proces)"]
        POS["POS PWA"]
        KDS["KDS PWA"]
        PRN["Printer"]
        FISC["L-PFR"]
    end

    subgraph Cloud["Cloud"]
        CAPI["Cloud API"]
        CW["Cloud Worker"]
        ADM["Admin Web"]
        OWM["Owner Mobile"]
        CADM["Central Admin (Phase 7)"]
    end

    POS --> GW
    KDS --> GW
    GW --> PRN
    GW --> FISC
    GW <-->|sync| CAPI
    CAPI <--> CW
    ADM --> CAPI
    OWM --> CAPI
    CADM --> CAPI
```

---

## 11. Health / Observability po runtime-u

| Runtime      | `/live`   | `/ready`                     | `/build-info`       | Ključne metrike                                                                                                                              |
| ------------ | --------- | ---------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Site Gateway | Da        | Da (SQLite, WS, print queue) | Da                  | SQLite status, cloud connection, last sync, entitlement state, POS/KDS connections, printer queue, fiscal provider, disk space, clock health |
| Cloud API    | Da        | Da (PG, Redis)               | Da                  | API latency/error, DB latency, outbox depth, sync lag, realtime connections                                                                  |
| Cloud Worker | Da        | Da (PG, Redis)               | Da                  | Job queue depth, retry rate, dead letter count                                                                                               |
| Admin Web    | Da        | Da                           | Da                  | Page load, WebSocket conn                                                                                                                    |
| Owner Mobile | N/A       | N/A                          | Da (build metadata) | Crash-free rate, push delivery                                                                                                               |
| POS/KDS      | N/A (PWA) | N/A                          | Da                  | Gateway connection, frame time                                                                                                               |

---

## 12. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 8, 14, 24–30, 49, 50–51, 54–56, 124–126
- `UGOSTITELJSKI_POS_MASTER_SPEC` — sekcije 3.1–3.4, 18, 30
- ADR-0005 (Backend Framework), ADR-0006 (POS/KDS Runtime), ADR-0007 (Owner Mobile Stack)
- Povezani dokumenti: `system-context.md`, `deployment-topology.md`, `sync-protocol.md`
