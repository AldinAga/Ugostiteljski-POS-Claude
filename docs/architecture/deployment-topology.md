# Deployment Topology

**Faza:** 0 — Technical Bootstrap & Architecture
**Status:** Dokumentovano, baseline za Phase 1
**Provider-neutral:** Cloud provider zaključava se ADR-om; ovaj dokument definiše zahteve, ne konkretan vendor.

---

## 1. Principi

- Lokalni restoran **ne sme zavisiti od cloud dostupnosti** za svakodnevni rad.
- Cloud je provider-neutral, container runtime + managed servisi.
- Kubernetes **nije** uvoditi na početku ako nije potreban.
- Lokalni Kubernetes u restoranu je **nikad** za V1.
- Site Gateway ne mora biti Docker-only ako to otežava pristup printerima, USB uređajima, fiskalnom hardveru ili service startup.

---

## 2. Cloud Deployment

### 2.1 Provider-neutral zahtevi

```text
container runtime
managed PostgreSQL
Redis
S3-compatible object storage
TLS (terminacija na load balancer)
secrets management
load balancer
monitoring (OpenTelemetry, Prometheus, Grafana)
automated backup
```

### 2.2 Topologija cloud servisa

```mermaid
flowchart LR
    LB["Load Balancer / TLS"]
    API["Cloud API (NestJS) — replicable"]
    WORKER["Cloud Worker (background jobs / sync)"]
    PG["Managed PostgreSQL (source-of-truth)"]
    REDIS["Managed Redis (queue / cache)"]
    S3["S3-compatible object storage"]
    MON["Observability: OTel / Prometheus / Grafana"]

    LB --> API
    API --> PG
    API --> REDIS
    API --> S3
    WORKER --> PG
    WORKER --> REDIS
    API --> MON
    WORKER --> MON
```

### 2.3 Odluke

| Odluka         | Baseline                                                |
| -------------- | ------------------------------------------------------- |
| Cloud provider | neutralan, zaključati ADR-om                            |
| Container      | Da                                                      |
| Kubernetes     | Ne na početku; kasnije samo ako postoji stvarna potreba |
| Cloud DB       | Managed PostgreSQL                                      |
| Queue          | Redis (BullMQ) — nije source-of-truth                   |
| Object storage | S3-compatible                                           |
| Environments   | local, test, staging, production (opcionalno pilot)     |

### 2.4 Kubernetes odluka (ADR-0014 dopuna)

- Ne uvoditi Kubernetes dok ne postoji nezavisno skaliranje ili zaseban failure domain.
- Cloud API je modularni monolit; po default-u deploy-uje se kao jedan aplikativni servis + worker runtime.
- Kasniji izdvajanje kandidati: Analytics workers, Notifications, Central Subscription Platform.

---

## 3. Site Gateway Deployment

### 3.1 Forma

Site Gateway je **OS service**, ne otvoreni browser tab.

- Windows service / Linux service
- SQLite WAL local baza
- WebSocket server za POS/KDS
- lokalni REST API
- print queue i printer adapteri (USB, mreža, ESC/POS)
- opcioni lokalni fiscal adapter (L-PFR)
- outbox/inbox za cloud sync
- update integration hook

### 3.2 Site Gateway topologija

```mermaid
flowchart LR
    subgraph LokalnaMreza["Lokalna mreža restorana"]
        GW["Site Gateway — OS service<br/>SQLite WAL / WebSocket / REST / print / fiscal"]
        POS["POS Touch PWA"]
        KDS["KDS PWA"]
        PRN["Termalni štampač (USB / mreža / ESC/POS)"]
        FISC["L-PFR / bezbednosni element"]
    end

    subgraph Cloud["Cloud"]
        CLOUD["Cloud API + Worker + PostgreSQL"]
    end

    POS -->|WebSocket / REST| GW
    KDS -->|WebSocket / REST| GW
    GW -->|print job / queue| PRN
    GW <-->|fiscal adapter| FISC
    GW <-->|sync: TLS + per-device credential| CLOUD
```

### 3.3 Instalacija i životni ciklus

- Gateway se registruje kao device vezan za `tenant + location + device_type`.
- Instalacija: service installer; restart mora biti bezbedan (WAL preživljava restart).
- Update: staged, uz `protocol_min` / `protocol_max` proveru protokola.
- Nakon ponovne instalacije uređaja, sistem mora moći da povuče cloud konfiguraciju.
- Local update integration hook je predviđen.

**Windows instalacija (Setup.exe).** Gateway se na Windows 10/11 x64 instalira
programom `UgostiteljskiPOS-Gateway-Setup.exe` (Inno Setup 6; detalji u
`apps/site-gateway/README.md`, "Instalacioni program (Windows)"). Izvršni fajlovi
idu u `C:\Program Files\UgostiteljskiPOS Gateway\` (sopstveni Node 24.22.3 u
`node\`, WinSW servis u `service\`), u koji pišu samo administratori. Sve što
gateway i updater pišu je u `C:\ProgramData\UgostiteljskiPOS\Gateway\`: `.env`,
`data\` (SQLite baza, `cloud-link.json`), `logs\`, `installs\<verzija>\` i
junction `current` na aktivnu verziju (raspored koji koristi ADR-0021 updater).
Servis se zove `UgostiteljskiPOS-Gateway`, radi kao `NT AUTHORITY\LocalService`,
startuje automatski i Windows ga ponovo pokreće posle pada (5 s, 10 s, 60 s;
posle povezivanja sa oblakom gateway izlazi sa kodom 75 radi učitavanja
identiteta). Servis pokreće `current\dist\boot.js`; update se završava izlazom
75, a ako se nova verzija ne podigne (3 starta, neuspelo učitavanje ili
`/health/ready` posle 5 min), `boot.js` po markeru `data\update-pending.json`
vraća `current` na prethodnu verziju (ADR-0021, odeljak "Izmenjeno"). Ponovno
pokretanje, WinSW, kod 75 i rollback još nisu proveravani na pravom računaru
(M5, M6, M16 u `docs/runbooks/gateway-setup-manual-checklist.md`).
Instalirani gateway sluša na portu 13100; firewall pravilo
`UgostiteljskiPOS Gateway (TCP 13100)` dozvoljava dolazni TCP 13100 samo na
privatnom mrežnom profilu. Deinstalacija podrazumevano čuva `data\` i `.env`.

### 3.4 Site Gateway state persistence

- Local operational DB (SQLite) mora preživeti restart.
- Outbox/inbox podaci ne smeju biti samo u RAM-u — traju u SQLite WAL.
- Periodični secure snapshot važnih lokalnih podataka.
- Nereplikovane lokalne transakcije imaju recovery proceduru.

---

## 4. POS / KDS Deployment

### 4.1 Forma

POS i KDS su **PWA / kiosk-capable** aplikacije na kijama unutar lokalne mreže.

- React + TypeScript + Vite
- PWA / kiosk mod
- optimizovane za touchscreen (1024x768 i više)
- bez obaveznog fizičkog keyboard-a
- komuniciraju sa Site Gateway-em preko REST + WebSocket

### 4.2 POS topologija

```text
POS PWA (kiosk)
↓ REST + WebSocket
Site Gateway
```

### 4.3 KDS topologija

```text
KDS PWA (kiosk, fullscreen)
↓ REST + WebSocket
Site Gateway
```

### 4.4 Device management

Svaki uređaj se registruje:

- device ID
- tenant, location
- tip uređaja (POS, KDS, backoffice, gateway, printer agent, owner mobile)
- naziv, OS/app verzija
- station
- poslednji heartbeat
- last sync
- aktivan/revoked
- assigned printeri
- fiskalni profil, ako relevantno

Administrator mora moći da revoke-uje izgubljeni uređaj. Cloud → Gateway device revoke ide kroz inbox revision sync.

---

## 5. Network Architecture

### 5.1 LAN nije trusted

> Gost na Wi-Fi mreži ne sme moći koristiti Gateway API samo zato što zna IP adresu.

- POS/KDS moraju imati device/session authorization.
- Network discovery nije authentication.
- Preporuka: izolovana lokalna mreža za operativne uređaje (POS, KDS, Gateway, printeri, fiscal element) odvojena od guest Wi-Fi.

### 5.2 Lokalna mreža

```text
[operativna LAN]
   ├── Site Gateway (OS service)
   ├── POS kije
   ├── KDS kije
   ├── termalni štampači (USB/mreža)
   └── L-PFR / bezbednosni element

[guest Wi-Fi]
   └── izolovano, bez pristupa operativnom LAN-u
```

### 5.3 Izlazna WAN veza

- Gateway uspostavlja izlaznu TLS vezu ka Cloud API (mTLS ako deployment model praktično podržava).
- Lokalni uređaji ne izlaze direktno na cloud; idu preko Gateway-a.
- Cloud je dostupan kroz TLS svuda gde komunikacija izlazi iz lokalnog procesa.

### 5.4 Security na mrežnom nivou

- TLS svuda gde komunikacija izlazi iz lokalnog procesa.
- Rate limiting, brute-force zaštita.
- Secrets nikada u mobilnoj aplikaciji.
- Fiskalni sertifikati i bezbednosni elementi su posebno osetljiv materijal.

---

## 6. Environments

Minimum:

```text
local
test
staging
production
```

Opcionalno: `pilot`.

- Production data se ne kopira u development bez anonimizacije i procedure.
- Staging se koristi za CI/CD i verifikaciju pre production-a.
- Finalni production rollout pripada Phase 8.

---

## 7. Backup i Disaster Recovery

### 7.1 Cloud

- Automatski DB backup
- Point-in-time recovery gde infrastruktura dozvoljava
- Enkriptovani backup
- Lifecycle retention
- Periodični restore test
- Backup konfiguracije i objekata/slika (S3)

### 7.2 Lokal (Gateway)

- SQLite WAL preživljava restart
- Outbox/write-ahead podaci nisu samo u RAM-u
- Periodični secure snapshot važnih lokalnih podataka
- Nakon reinstalacije, sistem povlači cloud konfiguraciju
- Nereplikovane lokalne transakcije imaju recovery proceduru

---

## 8. Observability u deployment kontekstu

- Health endpoints: `/live`, `/ready`, `/build-info` za svaki runtime.
- Device heartbeat (gateway, POS, KDS).
- Sync lag metrika.
- Print queue status.
- Fiscal provider status.
- Backup restore drill pre Phase 8.

---

## 9. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 73–76, 58, 29
- ADR: ADR-0014 (Deployment), ADR-0020 (Offline Architecture)
- Povezani dokumenti: `system-context.md`, `runtime-list.md`, `local-cloud-ownership.md`
