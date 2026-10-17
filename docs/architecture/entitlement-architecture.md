# Entitlement Architecture

> **Superseded in part (phase 2, migration 0038).** POS no longer has its own central admin
> (`central-admin-web`, `/central/*`), plans, subscriptions or licence signing
> (`ENTITLEMENT_*`, `CENTRAL_JWT_*`, `SUBSCRIPTION_WEBHOOK_SECRET`). Restaurants, modules and
> licences come from Centralni admin (`CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_SERVICE_TOKEN`;
> `tenant_licence_state`, `LicenceGuard`); the site gateway verifies Centralni admin's licence
> offline. Sections below that describe the removed pieces are historical.

**Faza:** 0 — Technical Bootstrap & Architecture
**Status:** Dokumentovano, baseline

---

## 1. Osnovni principi

- **Entitlement ≠ Feature Flag**. Feature flag služi rolloutu/eksperimentu. Entitlement govori da li korisnik ima pravo na modul (komercijalno).
- **Centralni sistem je authority** za: plan, cenu, billing period, datum početka, datum isteka, payment status, trial, suspenzija, reaktivacija, feature entitlements.
- **Lokalni sistem samo prima i sprovodi** entitlement stanje.
- **Kriptografski potpis**: Centralni privatni ključ potpisuje entitlement. Gateway poseduje samo javni ključ(e) za verifikaciju.
- **Centralni privatni ključ nikada ne ide u restoran**.
- **Offline verifikacija**: Gateway verifikuje potpis, tenant, revision, `valid_until` lokalno bez internet veze.
- **Hard lock po isteku**: Kada pretplata istekne (`valid_until` prođe), korisnik ne može da koristi nijednu poslovnu funkciju.

---

## 2. Entitlement Payload (sekcija 17.3 Master Spec, sekcija 41 Phase 0)

```json
{
  "tenant_id": "...",
  "subscription_id": "...",
  "status": "active",
  "valid_from": "2026-01-01T00:00:00Z",
  "valid_until": "2027-01-01T00:00:00Z",
  "issued_at": "2026-01-01T00:00:00Z",
  "revision": 42,
  "features": [
    { "module_key": "pos", "enabled": true },
    { "module_key": "kds", "enabled": true },
    { "module_key": "inventory", "enabled": true },
    { "module_key": "procurement", "enabled": false },
    { "module_key": "fiscalization_rs", "enabled": true },
    { "module_key": "analytics", "enabled": true },
    { "module_key": "owner_mobile", "enabled": true }
  ],
  "locations_limit": 5,
  "users_limit": 20,
  "nonce": "cryptographically_random",
  "key_id": "key-2026-01",
  "signature": "base64_ed25519_signature"
}
```

### Polja

| Polje             | Opis                                                                  |
| ----------------- | --------------------------------------------------------------------- |
| `tenant_id`       | Ciljna tenant organizacija                                            |
| `subscription_id` | Referenca na centralni subscription zapis                             |
| `status`          | `active`, `trial`, `suspended`, `expired`                             |
| `valid_from`      | Od kada važi (UTC)                                                    |
| `valid_until`     | Do kada važi (UTC) — hard lock boundary                               |
| `issued_at`       | Vreme izdavanja (za clock rollback detekciju)                         |
| `revision`        | Monoton inkrement za out-of-order zaštitu                             |
| `features`        | Niz module entitlements (module_key + enabled)                        |
| `locations_limit` | Maksimalan broj lokacija (null = unlimited)                           |
| `users_limit`     | Maksimalan broj zaposlenih (null = unlimited)                         |
| `nonce`           | Zaštita od replay-a                                                   |
| `key_id`          | Identifikator javnog ključa za verifikaciju (key rotation)            |
| `signature`       | Ed25519 potpis nad canonicalizovanim payload-om (bez signature polja) |

---

## 3. Entitlement Signing (sekcija 41 Phase 0)

### 3.1 Central Signer (Central Subscription Platform)

```text
Central signer
↓
signed entitlement snapshot
↓
Cloud API (preko webhook / API)
```

- Privatni ključ: Ed25519 (ili ekvivalentni moderni algoritam).
- Ključ se rotira periodično.
- Signer nikada ne deli privatni ključ.
- Payload se canonicalizuje (deterministička JSON serijalizacija, npr. RFC 8785) pre potpisivanja.

### 3.2 Gateway Verification (sekcija 41 Phase 0)

```text
Gateway
↓
verify signature (javni ključ iz trust store, po key_id)
↓
tenant verify (tenant_id match)
↓
revision verify (revision > last_activated_revision)
↓
valid_until verify (valid_until > now_local_trusted)
↓
atomic activation (SQLite transakcija: upiši entitlement_snapshot + ažuriraj ModuleAccessResolver policy)
↓
POS/KDS receive realtime state change
```

### 3.3 Verification Failure Modes

| Greška                            | Ponašanje                                                      |
| --------------------------------- | -------------------------------------------------------------- |
| Invalid signature                 | Odbaci, log, alert; ne menja stanje                            |
| Tenant mismatch                   | Odbaci, log, alert                                             |
| Stale revision (≤ last_activated) | Odbaci (out-of-order protection)                               |
| Expired (`valid_until` ≤ now)     | Odbaci, aktivira hard lock                                     |
| Clock rollback detected           | Označi `CLOCK_TAMPER_SUSPECTED`, zahteva online reverifikaciju |

---

## 4. Key Rotation (sekcija 42 Phase 0)

- Gateway trust store može imati **više validnih javnih ključeva** tokom rotacije.
- `key_id` u payload-u pokazuje na ključ za verifikaciju.
- Rotacija proces:
  1. Centralni sistem generiše novi key pair.
  2. Javni ključ se distribuira ka svim Gateway-ima (preko Cloud sync inbox).
  3. Postoji preklapanje perioda (npr. 30 dana) gde su i stari i novi ključ validni.
  4. Novi entitlements se potpisuju novim ključem.
  5. Nakon isteka preklapanja, stari ključ se uklanja iz trust store-a.
- Centralni privatni ključ nikada ne ide u restoran.

---

## 5. Offline Verification (sekcija 17.5 Master Spec)

### 5.1 Pravila

```text
- ako postoji važeći potpisani entitlement čiji `valid_until` još nije prošao → lokal nastavlja rad
- ako `valid_until` prođe → hard lock čak i bez interneta
- kada centralni sistem ponovo postane dostupan → refresh i reaktivacija ako je pretplata obnovljena
```

### 5.2 Clock Rollback Protection (sekcija 43 Phase 0, 17.6 Master Spec)

Gateway čuva:

```text
last_trusted_central_time
```

- Prilikom uspešnog sync-a sa cloud-om, Gateway ažurira `last_trusted_central_time = cloud_server_time`.
- Prilikom offline verifikacije, koristi `max(local_clock, last_trusted_central_time)` za `valid_until` proveru.
- Detektuje značajno vraćanje lokalnog clock-a (npr. > 1 sat unazad).
- Označava stanje kao `CLOCK_TAMPER_SUSPECTED`.
- Zahteva online reverifikaciju ili kontrolisani support override.

---

## 6. SubscriptionGuard Contract (sekcija 40 Phase 0)

### 6.1 Stabilni interfejs

```typescript
interface SubscriptionGuard {
  check(context: GuardContext): GuardResult;
}

interface GuardContext {
  tenantId: string;
  locationId: string;
  moduleKey?: string;
  userId?: string;
  deviceId?: string;
  action: string; // npr. "orders.create", "payments.capture"
}

interface GuardResult {
  allowed: boolean;
  reason?: string; // kod za frontend (ENTITLEMENT_EXPIRED, MODULE_DISABLED, LOCATION_LIMIT_EXCEEDED)
  entitlementSnapshot?: EntitlementSnapshot;
  retryAfter?: number; // sekunde do sledeće proverice
}
```

### 6.2 Primena na nivoima

1. **API middleware/gateway** — Cloud API i Gateway REST
2. **Web Backoffice route guard** — Admin Web
3. **POS guard** — POS Web (pre slanja komande Gateway-u)
4. **KDS guard** — KDS Web
5. **Mobile guard** — Owner Mobile
6. **Site Gateway guard** — Lokalni enforcement
7. **Background job guard** — Cloud Worker / Gateway sync jobs za poslovne operacije

### 6.3 Dozvoljene tehničke rute u locked stanju

Samo ono što je neophodno za reaktivaciju i dijagnostiku:

- login/identity provera
- logout
- subscription status prikaz
- refresh entitlement-a
- ekran sa porukom da je pretplata istekla
- link/QR/instrukcija za obnovu pretplate
- minimalni support/health endpoint
- webhook receiver iz centralnog sistema

---

## 7. ModuleAccessResolver Contract (sekcija 40 Phase 0)

```typescript
interface ModuleAccessResolver {
  resolve(params: ResolveParams): ModuleAccessResult;
}

interface ResolveParams {
  tenantId: string;
  locationId: string;
  moduleKey: string;
  userId?: string;
  deviceId?: string;
}

interface ModuleAccessResult {
  enabled: boolean;
  reason?: string; // kod: MODULE_DISABLED_BY_CENTRAL, MODULE_DISABLED_BY_TENANT, LOCATION_LIMIT_EXCEEDED, USER_LIMIT_EXCEEDED
  config?: Record<string, unknown>; // module-specific config
}
```

- Business modul ne treba da zna kriptografske detalje entitlement-a.
- `ModuleAccessResolver` koristi `EntitlementSnapshot` + `ModulePolicy` (iz cloud sync inbox) da reši access.
- Policy granice (sekcija 38 Phase 0):
  - `central_control_allowed`: centralni sistem može onemogućiti
  - `tenant_toggle_allowed`: tenant admin može onemogućiti
  - `location_override_allowed`: location admin može onemogućiti

---

## 8. Subscription Hook (sekcija 17.2 Master Spec)

```typescript
interface SubscriptionEntitlementProvider {
  getEntitlement(tenantId: string): EntitlementSnapshot | null;
  refreshEntitlement(tenantId: string): Promise<EntitlementSnapshot>;
  verifySignedEntitlement(token: string): VerificationResult;
  getSubscriptionStatus(tenantId: string): SubscriptionStatus;
}
```

### Implementacije

| Implementacija                     | Koriscenje                                                                               |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `DevelopmentEntitlementProvider`   | Development, bez centralnog sistema; uvek vraća validan entitlement sa dugom valid_until |
| `CentralSystemEntitlementProvider` | Production; zove centralni sistem, cache-ira, obezbeđuje refresh                         |

---

## 9. Webhook Events iz Centralnog Sistema (sekcija 17.8 Master Spec)

| Event                      | Payload                                       | Akcija na strani Cloud/Gateway                              |
| -------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| `subscription.activated`   | `{ tenant_id, subscription_id, entitlement }` | Cloud cache + sync outbox → Gateway inbox                   |
| `subscription.updated`     | `{ tenant_id, subscription_id, entitlement }` | Isto                                                        |
| `subscription.expiring`    | `{ tenant_id, days_remaining }`               | Notification dispatch                                       |
| `subscription.expired`     | `{ tenant_id }`                               | Sync outbox → Gateway inbox (entitlement sa status=expired) |
| `subscription.suspended`   | `{ tenant_id, reason }`                       | Isto                                                        |
| `subscription.reactivated` | `{ tenant_id, subscription_id, entitlement }` | Isto                                                        |
| `entitlement.rotated`      | `{ tenant_id, new_key_id, new_public_key }`   | Gateway trust store update                                  |

Webhook mora imati: potpis, timestamp, replay zaštitu, idempotency ID.

---

## 10. Notification Pragovi (sekcija 17.7 Master Spec)

| Prag               | Kanal                                           |
| ------------------ | ----------------------------------------------- |
| 14 dana pre isteka | in-app banner, push, e-mail                     |
| 7 dana             | in-app banner, push, e-mail                     |
| 3 dana             | in-app banner, push, e-mail                     |
| 1 dan              | in-app banner, push, e-mail                     |
| dan isteka         | in-app banner, push, e-mail                     |
| odmah po isteku    | in-app banner, push, e-mail (hard lock aktivan) |

Administratori mogu utišati ponavljajuću UI poruku samo do sledećeg praga, ne i ukloniti činjenicu isteka.

---

## 11. Hard Lock Implementacija (sekcija 17.4 Master Spec)

### 11.1 Ponašanje

- Kada `valid_until` prođe → svi poslovni endpoint-i prelaze u lock stanje.
- `SubscriptionGuard.check` vraća `allowed: false, reason: "ENTITLEMENT_EXPIRED"`.
- `ModuleAccessResolver.resolve` vraća `enabled: false` za sve module.
- POS/KDS/UI prikazuju lock ekran sa QR/linkom za obnavljanje.

### 11.2 Konfiguraciona politika (za buduću fleksibilnost)

```text
READ_ONLY_AFTER_EXPIRY = false  (default: hard lock)
```

Ako vlasnik projekta ostane pri hard-lock zahtevu, tehnički ga podržati, ali ostaviti konfiguracionu politiku za budući `READ_ONLY_AFTER_EXPIRY`, bez aktivacije po default-u.

---

## 12. Development / Testing

### 12.1 DevelopmentEntitlementProvider

- Uvek vraća validan entitlement sa `valid_until` +1 godina.
- Svi moduli enabled.
- Nema signature verification (ili koristi poznati test ključ).

### 12.2 Test scenariji (sekcija 86 Phase 0)

```text
Central test signer
↓
signed entitlement revision 10
↓
Gateway
↓
verify signature
↓
atomic activate
↓
POS receives realtime state

zatim:
revision 9 → mora biti odbijena
Invalid signature → mora biti odbijena
```

---

## 13. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 38, 39, 40, 41, 42, 43, 99
- `UGOSTITELJSKI_POS_MASTER_SPEC` — sekcija 17
- ADR-0018 (Module/Entitlement Boundary), ADR-0019 (Device Identity)
- Povezani dokumenti: `sync-protocol.md`, `local-cloud-ownership.md`, `domain-boundaries.md`, `runtime-list.md`
