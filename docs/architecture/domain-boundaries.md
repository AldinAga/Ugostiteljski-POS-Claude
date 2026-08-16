# Domain Boundaries

**Faza:** 0 — Technical Bootstrap & Architecture
**Status:** Dokumentovano, baseline

---

## 1. Arhitektonski stil

> Modular Monolith + Event-Driven Boundaries + Edge Site Gateway.

Ne počinjati kao mikroservisna platforma. Domeni ostaju jasno razdvojeni, ali žive u jednom modularnom monolit runtime-u (cloud) i jednom edge runtime-u (Gateway).

Svaki domen poseduje svoje write modele i poslovna pravila. Dozvoljena komunikacija je **Application contract** ili **Domain event**. Nije dozvoljeno da moduli proizvoljno menjaju tuđe tabele.

---

## 2. Domeni

```text
Identity
Tenancy
Devices
Modules
Subscription
Catalog
Orders
Payments
Cash
Receipts
Production
Inventory
Procurement
Fiscalization
Analytics
Notifications
Audit
```

---

## 3. Granice domena (write ownership)

Write ownership mora biti jasan. Cross-domain read može koristiti projections/query service, ali write ownership pripada tačno jednom domenu.

### Identity / Tenancy

Owns:

- tenants
- legal_entities
- locations
- users
- employees
- roles
- permissions
- role_permissions
- employee_location_assignments
- sessions

### Devices

Owns:

- devices
- device identities
- device_station_assignments
- pairing state

### Venue (unutar Identity/Tenancy ili zaseban)

Owns:

- rooms
- tables
- stations

### Catalog

Owns:

- categories
- products
- product_variants
- modifiers
- modifier_groups
- product_modifier_groups
- price_lists
- price_list_items
- tax_profiles
- product_tax_mappings

### Orders

Owns:

- orders
- order_items
- order_item_modifiers
- order_status_history
- production_tickets
- production_ticket_items
- production_status_history

### Payments / Cash

Owns:

- payments
- payment_allocations
- payment_methods
- cash_sessions
- cash_movements
- discounts
- voids
- refunds

### Receipts

Owns:

- internal_receipts
- print jobs (routing / document rendering)

### Production

Owns:

- production tickets state machine
- KDS status transitions
- SLA timers

### Inventory

Owns:

- stock_items
- units
- unit_conversions
- recipes
- recipe_versions
- recipe_components
- warehouses
- stock_movements (stock ledger)
- stock_balances (cache/projekcija)
- stock_reservations
- stocktakes
- stocktake_lines
- waste_records
- transfers

### Procurement

Owns:

- suppliers
- supplier_items
- purchase_orders
- purchase_order_lines
- goods_receipts
- goods_receipt_lines
- supplier_returns

### Fiscalization (izolovan bounded context / adapter)

Owns:

- fiscal_documents
- fiscal_attempts
- fiscal_profiles
- fiscal_reconciliation_jobs
- fiscal status state machine

`FiscalizationProvider` interfejs — ostatak POS-a ne zavisi od konkretne PFR implementacije.

### Subscription (lokalni deo)

Owns:

- entitlement_snapshots (lokalno keširani, verifikovani)
- subscription_events (lokalni pregled)
- subscription_notifications

Cena/billing pravila **ne** pripadaju ovom domenu — to je odgovornost centralnog sistema.

### Analytics

Owns:

- agregacije/projekcije
- reporting izlazi (CSV/XLSX/PDF)
- item profitability

Nije source-of-truth za transakcije; čita iz drugih domena kroz projekcije.

### Notifications

Owns:

- notifications
- Notification Center
- delivery kanali (push/e-mail/SMS) kroz adaptere

### Audit

Owns:

- audit_logs

Append-only iz ugla aplikacije. Audit je first-class domen, ne side-effect.

### Platform (cross-cutting)

Owns:

- integration_configs
- webhook_deliveries
- sync_outbox
- sync_inbox
- system_health_events
- module_registry
- configuration

---

## 4. Komunikacija između domena

### 4.1 Dozvoljeni kanali

```text
Application contract  →  sinhroni poziv / REST unutar istog runtime-a
Domain event          →  asinhroni, preko transactional outbox → inbox
```

Nije dozvoljeno direktno menjanje tuđih tabela. Čitanje tuđih podataka ide kroz projektovanu/query kontrakt, ne kroz write ownership tuđeg domena.

### 4.2 Primer komunikacije

```text
Orders (OrderSentToProduction)
   │  event
   ▼
Production (kreira production tikete, rutira po stanici)
   │  event (ProductionItemReady)
   ▼
Orders (ažurira order_item status)
```

```text
Orders (OrderPaid)
   │  event
   ▼
Inventory (rezervacija → potrošnja prema normativu)
```

```text
Orders (OrderPaid)
   │  event
   ▼
Fiscalization (fiscalizeSale request)
   │  event (FiscalizationSucceeded/Failed)
   ▼
Orders / Receipts (štampa)
```

---

## 5. Domain events (predloženi)

```text
OrderCreated
OrderItemAdded
OrderSentToProduction
ProductionItemAccepted
ProductionItemReady
OrderReady
OrderServed
PaymentRecorded
OrderPaid
OrderClosed
OrderVoided
RefundCreated
StockReserved
StockConsumed
StockReleased
StockBelowMinimum
GoodsReceived
StocktakeCompleted
FiscalizationRequested
FiscalizationSucceeded
FiscalizationFailed
PrintRequested
PrintFailed
ShiftOpened
ShiftClosed
EntitlementUpdated
SubscriptionExpiring
SubscriptionExpired
```

Za pouzdano slanje cloud događaja koristiti transactional outbox.

---

## 6. Event envelope (standard)

```json
{
  "event_id": "...",
  "event_type": "PaymentCommitted",
  "schema_version": 1,
  "tenant_id": "...",
  "location_id": "...",
  "aggregate_id": "...",
  "occurred_at": "...",
  "correlation_id": "...",
  "causation_id": "...",
  "payload": {}
}
```

- `event_id` je stabilan i koristi se za deduplication.
- `schema_version` se ne menja neprimetno; consumer eksplicitno zna koje verzije podržava.
- `correlation_id` prati ceo request chain (POS → Gateway → Payment → Fiscalization → Print → Cloud sync).

---

## 7. Transactional outbox (critical pattern)

```text
DB transaction
├── business state
└── outbox event
```

Nakon commit-a worker šalje event.

Ne koristiti:

```text
DB commit
↓
send event
```

bez durable outbox-a, jer crash između ta dva koraka gubi događaj.

---

## 8. Inbox / deduplication

Svaki sync/event consumer mora biti idempotentan. Isti event dva puta ne sme duplirati:

- payment
- order
- fiscal document
- stock movement
- entitlement activation

---

## 9. Konkretni primeri granica između ključnih domena

### Orders ↔ Payments

- Orders vodi order state machine i stavke.
- Payments vodi capture/refund i payment allocations.
- Payment ne vrši sebi naplatu i ne stvara order; reaguje na domain event ili application contract.

### Orders ↔ Inventory

- Orders pokreće rezervaciju lagera pri slanju u pripremu.
- Inventory je vlasnik ledgera i rezervacija.
- Kada order finalizuje, rezervacija prelazi u potrošnju; ako je otkazano pre pripreme, oslobađa se; ako je pripremljeno pa otkazano, knjiži se waste, ne lažno vraćanje na lager.

### Orders ↔ Fiscalization

- Fiscalization je izolovan adapter; ne vodi order.
- Fiskalna idempotentnost: retry nakon timeouta nikada ne sme naslepo izdati drugi fiskalni račun.

### Orders ↔ Production (KDS)

- Orders šalje stavke ka proizvodnoj stanici.
- Production vodi tiket statusnu mašinu.
- POS mora u realnom vremenu dobiti status spremnosti stavke.

---

## 10. Tenancy / tenant izolacija kroz domeni

Svaki tenant-scoped entitet i API moraju biti tenant-safe. Request chain:

```text
Identity
↓
Tenant Context
↓
Location Scope
↓
SubscriptionGuard
↓
ModuleAccessResolver
↓
RBAC
↓
Business rule
```

Frontend filtering nije security boundary. Razmotriti PostgreSQL RLS kao defense-in-depth (ne zamena za application authorization).

---

## 11. Modular monolith vs mikroservisi

Prednosti modular monolit za V1:

- jednostavniji deployment
- jednostavnije transakcije
- brži razvoj
- manje DevOps površine
- jednostavniji debugging i migrations
- manje distributed failure scenarija

Mikroservis se izdvaja tek kada postoji konkretan razlog:

- nezavisno skaliranje
- zaseban failure domain
- zaseban ownership tim
- zaseban deployment lifecycle

Mogući kasniji kandidati: Analytics workers, Notifications, Central Subscription Platform.

---

## 12. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 2, 19, 20, 21, 23, 78
- `UGOSTITELJSKI_POS_MASTER_SPEC` — sekcije 23, 24
- ADR-0001 (Modular Monolith), ADR-0009 (Outbox/Inbox), ADR-0011 (Tenant Isolation)
- Povezani dokumenti: `system-context.md`, `local-cloud-ownership.md`, `sync-protocol.md`
