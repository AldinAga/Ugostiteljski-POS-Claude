# System Context

**Faza:** 0 — Technical Bootstrap & Architecture
**Status baseline** Dokumentovano, zaključano za Phase 1
**Veza sa specifikacijama**:

---

## 1. Svrha

Ovaj dokument opisuje sistem u celini njegove granice, komponente sa kojima komunicira i tokove koji povezuju lokalnu fizičku lokaciju sa centralnom platformom. Cilj je da svaki novi član tima može da shvati šta sistem jeste, šta jeste van njega i kako teče kritičan podatak.

---

## 2. System Context Diagram

```mermaid
flowchart TB
    subgraph LokalRestorana["Lokacija restorana (fizički objekat)"]
        POS["POS Touch (PWA)"]
        KDS["KDS Touchscreen (PWA)"]
        GATEWAY["Site Gateway<br/>OS service / SQLite WAL / WebSocket / Print queue"]
        PRINTER["Termalni štampač<br/>ESC|POS USB / mreža"]
        FPFR["Lokalni fiskalni element<br/>(L-PFR kada odobreno)"]
    end

    subgraph CloudBackend["Cloud Backend (-provider-neutral)"]
        CLOUDAPI["Cloud API<br/>NestJS / REST + OpenAPI"]
        CLOUDWORKER["Cloud Worker<br/>background jobs / outbox / sync"]
        POSTGRES["PostgreSQL<br/>primarni source-of-truth"]
        REDIS["Redis<br/>queue / cache (nije source-of-truth)"]
        OBJSTORE["S3-compatible objekt storage<br/>logoi / attachments / eksporti"]
    end

    subgraph CloudFrontend["Cloud Frontend"]
        ADMINWEB["Admin Web<br/>Next.js / backoffice"]
        OWNERMOBILE["Owner Mobile<br/>React Native / Expo"]
        CENTRALADMIN["Central Admin Web<br/>(Phase 7) zasebna auth granica"]
    end

    subgraph CentralniSistem["Budući centralni subscription sistem"]
        CENTRALSUB["Central Subscription Platform<br/>cijena / billing / expiry"]
        ENTITLESIGNER["Entitlement signer<br/>private key — nikada u restoran"]
    end

    subgraph SpoljniIntegratori["Spoljne integracije"]
        FISCALPROV["Fiscalization Provider<br/>Poredska uprava / eFiskalizacija"]
        PAYPROV["Payment Provider<br/>(kada konfigurisan)"]
        NOTIFPROV["Notification Provider<br/>push / e-mail / SMS"]
        BILLPROV["Billing Provider<br/>(odgovornost centralnog sistema)"]
    end

    POS -->|REST / WebSocket| GATEWAY
    KDS -->|REST / WebSocket| GATEWAY
    GATEWAY -->|ESC/POS, USB, mreža| PRINTER
    GATEWAY <-->|fiskalni adapter| FPFR
    FPFR <-->|zakonski tok| FISCALPROV

    GATEWAY <-->|sync: outbox / inbox, TLS, per-device credential| CLOUDAPI
    CLOUDAPI <--> CLOUDWORKER
    CLOUDWORKER <-->|outbox / dedup| POSTGRES
    CLOUDAPI <--> POSTGRES
    CLOUDAPI <--> REDIS
    CLOUDAPI <--> OBJSTORE

    ADMINWEB -->|REST + WS| CLOUDAPI
    OWNERMOBILE -->|REST + WS / push| CLOUDAPI
    CENTRALADMIN -->|REST| CLOUDAPI

    ADMINWEB -->|kreira/menja pretplatu| CENTRALSUB
    OWNERMOBILE <-->|refresh entitlement| CLOUDAPI
    CLOUDAPI <-->|entitlement snapshot, webhooks| CENTRALSUB
    ENTITLESIGNER -->|signed entitlement snapshot| CLOUDAPI
    CLOUDAPI -->|cached signed entitlement + javni ključ| GATEWAY

    CLOUDAPI <-->|adapter| PAYPROV
    CLOUDWORKER <-->|adapter| NOTIFPROV
    CENTRALSUB <--> BILLPROV
```

---

## 3. Glavne komponente sistema

### 3.1 Site Gateway (lokalni autoritet)

**Gde živi:** na fizičkoj lokaciji restorana, kao OS service (Windows/Linux).

**Šta jeste:** Jedini lokalni autoritet za POS/KDS operacije. Radi i kada WAN internet ne radi. Writer za lokalnu SQLite WAL bazu. L

**Odgovornosti:**

- lokalni POS API i REST
- lokalni KDS API i REST
- WebSocket realtime POS ↔ KDS
- SQLite WAL transakcije
- print queue i printer adapteri
- lokalni fiscal adapter gde je potreban
- local entitlement verify i enforcement
- SubscriptionGuard lokalno
- ModuleAccessResolver lokalno
- device registry lokalno
- cloud sync (outbox → cloud, inbox ← cloud)
- local audit
- diagnostics health ekran

**Šta nije:** Ne čuva pretplatu/billing pravila. Nije samo keš; jeste autoritet za lokalne operacije dok je WAN dostupan ili nedostupan.

---

### 3.2 Cloud API

**Gde živi:** Cloud (provider-neutral, container runtime).

**Šta jeste:** Centralni REST + OpenAPI backend za web/mobile klijente i sync primanje od Gateway-a.

**Odgovornosti:**

- REST API `/api/v1/...`
- Web Admin i Owner Mobile read/write operacije
- primanje sync događaja iz Gateway-a (inbox / deduplication)
- primanje webhook događaja iz centralnog subscription sistema
- distribucija signed entitlement snapshot-a ka Gateway-ima
- tenant context, RBAC, SubscriptionGuard na cloud nivou
- OpenAPI generacija
- error envelope standard
- correlation ID propagacija

**Šta nije:** Nije dependency za svaki račun. POS/KDS ne zovu Cloud API tokom aktivnog lokalnog rada.

---

### 3.3 Cloud Worker

**Gde živi:** Cloud, zaseban runtime gde je praktično.

**Šta jeste:** Background job procesor.

**Odgovornosti:**

- outbox shipping (cloud → eksterni sistemi, cloud → Gateway inbox)
- inbound sync processing (Gateway outbox → cloud commit)
- retryable background work (Redis/BullMQ)
- reconciliation jobs
- notification dispatch
- analytics agregacije (kasnije)

**Šta nije:** Nije gateway za finansijske podatke. PostgreSQL je source-of-truth, ne Redis.

---

### 3.4 POS Touch

**Gde živi:** PWA na kiju/POS terminalu unutar lokalne mreže.

**Šta jeste:** Touchscreen interfejs za šank/konobare.

**Šta jeste:** Twiljedbeni tok. WebSocket ka Gateway-u za realtime. Nije authoritative baza; IndexedDB/LocalStorage nije source-of-truth.

---

### 3.5 KDS Touchscreen

**Gde živi:** PWA na kiju u kuhinjskoj stanici unutar lokalne mreže.

**Šta jeste:** Realtime prikaz production tiketa sa statusima. WebSocket ka Gateway-u.

---

### 3.6 Admin Web

**Gde živi:** Cloud-hosted Next.js aplikacija.

**Šta jeste:** Backoffice za vlasnike/administratore/menadžere/magacin. Cloud-first modul.

---

### 3.7 Owner Mobile

**Gde živi:** React Native + Expo, Android/iOS instalacija na uređaju vlasnika.

**Šta jeste:** Upravljačka i analitička aplikacija. Cloud-first. Ne čuva secrets lokalno.

---

### 3.8 Central Admin Web (Phase 7)

**Gde živi:** Cloud-hosted Next.js aplikacija, zasebna auth granica.

**Šta jeste:** Interni kontrolni panel za centralni tim. Nije restoranska administracija.

---

## 4. Spoljne integracije

Svaka spoljna integracija ima adapter. Vendor SDK ne ide direktno kroz business domain.

| Integracija                             | Gde živi adapter                                          | Pristup                                    | Napomena                                                                       |
| --------------------------------------- | --------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------ |
| Fiscalization Provider (Poreska uprava) | Site Gateway lokalni fiscal adapter / L-PFR kada odobreno | zakonski tok prema zvaničnoj specifikaciji | Ne tretirati kao PDF/ESC-POS template; fiskalni model odobravanja se radi rano |
| Payment Provider                        | Cloud API adapter (ili lokalni kada hardver zahteva)      | eksplicitan timeout, idempotentan          | Ne čuva kartične podatke u POS-u                                               |
| Notification Provider (push/e-mail/SMS) | Cloud Worker adapter                                      | retryable, rate-limited                    | Koristi event-contracts                                                        |
| Billing Provider                        | centralni subscription sistem (spolja)                    | van okvira POS sistema                     | Cijena pretplate nije odgovornost ugostiteljskog sistema                       |
| Central Subscription Platform           | zaseban proizvod                                          | signed entitlement + webhooks              | POS sistem samo prima i sprovodi entitlement                                   |
| Thermal Printer (ESC/POS, USB, mreža)   | Site Gateway printer adapter                              | persistent print queue                     | Browser print nije jedini mehanizam                                            |
| L-PFR / bezbednosni element             | Site Gateway lokalni adapter                              | zakonski sertifikati                       | Ne sme se nekontrolisano kopirati u cloud backup                               |

---

## 5. Data Flow

### 5.1 Lokalni POS Order tok (local-first)

```text
Konobar dodaje artikal na POS
↓
POS šalje komandu ka Site Gateway (REST)
↓
Gateway SQLite transakcija
├── business state (order, order_items)
└── outbox event (OrderItemAdded)
↓
WebSocket broadcast ka KDS stanici
↓
KDS prikazuje novi tiket
```

WAN nije učestvovao u ovom toku. SQLite je committan lokalno. Outbox događaj čeka sync.

---

### 5.2 Gateway → Cloud sync tok

```text
local command
↓
SQLite transakcija + outbox event
↓
sync worker (Gateway)
↓
Cloud API (TLS, per-device credential)
↓
cloud inbox / deduplication
↓
cloud commit (PostgreSQL)
↓
ACK
↓
Gateway markira outbox red kao poslat
```

Gateway čuva događaj dok ne dobije validan ACK. Crash između slanja i ACK-a ne gubi dogažaj — idempotentan consumer ga ponovo obraduje bez dupliranja.

---

### 5.3 Cloud → Gateway sync tok (entitlement, module policy, device revoke)

```text
cloud durable config/event
↓
revision (ne timestamp)
↓
Gateway inbox
↓
validate (signature, tenant, revision, valid_until)
↓
atomic local apply (SQLite transakcija)
↓
ACK
```

Out-of-order revision se ne primenjuje. Starija revizija se odbija kada je novija već primenjena.

---

### 5.4 Realtime lokalni tok

```text
POS/KDS WebSocket
↓
Site Gateway (delta transport, nije source-of-truth)
↓
reconnect
↓
fetch snapshot / revision
↓
continue deltas
```

Realtime je delta transport. Recovery: disconnect → reconnect → fetch snapshot/revision → continue deltas.

---

### 5.5 Cloud realtime tok (Web Admin, Owner Mobile)

```text
client WebSocket / SSE
↓
Cloud API (client-safe realtime contract)
↓
ne šalje raw domain events direktno klijentima
```

---

### 5.6 Entitlement tok

```text
Central Subscription Platform
↓
signed entitlement snapshot (private key, nikada u restoran)
↓
Cloud API
↓
cached signed entitlement + javni ključ ka Gateway
↓
Gateway verify
├── signature verify
├── tenant verify
├── revision verify
└── valid_until verify
↓
atomic activation
↓
POS/KDS receive realtime module access change
```

Centralni privatni ključ nikada ne ide u restoran. Gateway trust store može imati više validnih javnih ključeva tokom rotacije.

---

## 6. Direktni uticaji koje dokumentacija objašnjava

- **Lokal mora da radi i kada WAN internet ne radi.** Cloud-only POS je neprihvatljiv za ozbiljan ugostiteljski objekat.
- **Cloud ne sme biti dependency za svaki račun.** Cloud availability ne sme zaustaviti aktivnu smenu.
- **Posedovništvo nad podacima je eksplicitno**, opisano u `local-cloud-ownership.md`.
- **Synki su idempotentni**, opisano u `sync-protocol.md`.
- **Entitlement je kriptografski potpisan**, opisano u `entitlement-architecture.md`.
- **Svaka spoljna integracija ima adapter boundary.** Vendor SDK ne ide direktno kroz business domain.

---

## 7. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 1–10, 24–27, 46–48
- `UGOSTITELJSKI_POS_MASTER_SPEC` — sekcija 18 (Gateway i sync), sekcija 17 (subscription)
- ADR set — `docs/adr`
- Povezani dokumenti u ovom folderu:
  - `deployment-topology.md`
  - `domain-boundaries.md`
  - `local-cloud-ownership.md`
