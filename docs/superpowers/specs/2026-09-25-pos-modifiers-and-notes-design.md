# POS modifiers and kitchen notes — design (feature #1, step 2)

**Status:** approved in chat 2026-09-25 · **Depends on:** step 1, commit `951480e`
("Price order items on the server, not from the client").

## 1. Goal

A cashier can pick a product's modifiers ("Velika", "Ovseno mleko", "Extra kačkavalj") and write
a kitchen note ("Bez luka") on the POS, and the kitchen sees them — including when the order was
taken while the internet was down (Site Gateway local-first path). Success = one real order taken
on the Docker stack with a modifier and a note, visible on the KDS board and priced by the cloud
exactly as the till showed it.

## 2. What already exists (do not rebuild)

- Schema: `modifier_groups` (min/max/isRequired), `modifiers` (priceDeltaMinor),
  `product_modifier_groups`, `order_item_modifiers`, `order_items.note`,
  `production_ticket_items.modifier_snapshot` / `note_snapshot`.
- Seed groups: Veličina (0–1), Mleko (1–1, required), Vrsta kore (1–1, required), Dodaci (0–3).
- `OrderService.addItem` accepts `modifiers[]` + `note`; since step 1 it prices modifiers from the
  database (`priceSource: 'catalog'`) and refuses modifiers outside the product's groups.
- KDS (`kds-web/src/components/OrderCard.tsx`) already renders modifiers and the note on the board
  and the expo view. **No KDS change is planned**; it is verified end to end.

## 3. Gaps this closes

| Gap                                                                                                                                                    | Where                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| POS catalog has no modifier groups (`listProducts` returns bare products)                                                                              | cloud-api `CatalogService.listProducts`            |
| POS has no UI to choose modifiers or write a note (only `QuantityModal`)                                                                               | pos-web                                            |
| Site Gateway drops modifiers and note: `local_order_items` has no columns, the add-item route and the `order.item_added.offline` payload carry neither | site-gateway                                       |
| Sync does not forward modifiers/note to `addItem`                                                                                                      | cloud-api `SyncService.applyOrderItemAddedOffline` |
| Group rules (required, min, max) are not enforced server-side (noted out of scope in step 1)                                                           | cloud-api `OrderService.priceFromCatalog`          |

## 4. Design

### 4.1 Catalog → POS (cloud-api)

`GET /catalog/products` (list) adds, per product, `modifierGroups: Array<{ id, name, minSelect,
maxSelect, isRequired, displayOrder, modifiers: Array<{ id, name, priceDeltaMinor, isDefault,
displayOrder }> }>` — **active** groups and **active** modifiers only, ordered by `displayOrder`.
Loaded with ONE extra query for the whole page (join `product_modifier_groups` →
`modifier_groups` → `modifiers` filtered by the page's product ids), never one per product. The
POS already caches the catalog, so the picker works offline once the catalog has loaded.

### 4.2 POS — "Stavka" dialog (pos-web)

- A product WITHOUT groups keeps today's `QuantityModal` flow, which gains only the note
  section below (so every product can carry a kitchen note).
- A product WITH groups opens `ItemOptionsModal`: quantity stepper (same as today), then one
  section per group:
  - `maxSelect === 1` → single-select chips; a required group pre-selects its `isDefault`
    modifier (or the first one if none is default).
  - `maxSelect > 1` → multi-select chips, further chips disabled once `maxSelect` is reached.
  - live price: `(basePriceMinor + Σ selected deltas) × quantity`, formatted like the cart.
  - "Dodaj" disabled until every required / `minSelect` group is satisfied; the unmet group is
    highlighted.
- Note section (shared component `ItemNoteField`, used by BOTH `ItemOptionsModal` and
  `QuantityModal`): quick-note chips `Bez luka`, `Bez leda`, `Ljuto`, `Blago`,
  `Dobro pečeno`, `Alergija`, `Za poneti` (fixed list in pos-web for now) that append/remove
  their text, plus a free-text input (device keyboard). Max 200 characters.
- Cart line shows selected modifiers (small, secondary text) and the note in quotes under the
  product name; line price includes modifier deltas.
- `cart.addProduct(product, quantity, employeeId, options?: { modifiers, note })` sends to the
  gateway `modifiers: [{ modifierId, name, priceDeltaMinor, quantity: 1 }]` and `note`.

### 4.3 Site Gateway (local-first)

- **Migration v11 → v12** (`migrate.ts` `applyAlterSteps` + `SCHEMA_VERSION = 12`, and the
  columns in `schema.sql` for fresh installs): `local_order_items.modifiers_json TEXT NOT NULL
DEFAULT '[]'`, `local_order_items.note TEXT`.
- `POST /orders/:localOrderId/items` body gains optional `modifiers` (max 20 entries:
  `modifierId` string ≤64, `name` string ≤150, `priceDeltaMinor` int (may be negative, e.g. „Bez sira“; a negative unit total is rejected — see §6a), `quantity` int 1–10)
  and optional `note` (string ≤200). `additionalProperties: false` stays.
- `LocalOrderService.addItem`: `lineTotalMinor = (unitPriceMinor + Σ delta×qty) × quantity` — the
  same formula as cloud `calculateOrderItemTotals` without tax/discount, so the offline total the
  till shows equals the cloud total. Stores `modifiers_json` / `note`; the outbox payload
  `order.item_added.offline` gains `modifiers` and `note`.
- Local order detail returned to the POS includes each item's `modifiers` and `note`.

### 4.4 cloud-api

- `OrderItemAddedOfflinePayload` gains `modifiers?` and `note?`; `applyOrderItemAddedOffline`
  forwards them to `addItem` (still `priceSource: 'catalog'`, so deltas and names are re-derived
  from the database; the payload's numbers are informational).
- `priceFromCatalog` enforces group rules for the product's groups: for each attached ACTIVE
  group count the selected modifiers (Σ quantity). A group that needs a choice (`isRequired` or
  `minSelect > 0`) with NOTHING selected gets its `isDefault` modifier(s) applied server-side
  (up to `max(minSelect, 1)`); only a group with no default is rejected with 400. Otherwise
  reject with 400 when count < `minSelect` or count > `maxSelect`. Message names the group
  (`„Mleko“: obavezan izbor`). Applies to every 'catalog' caller, so a bypassed till cannot send
  an invalid combination.
  _Why defaults instead of rejecting (added while planning, 2026-09-25):_ every seeded coffee
  has a required „Mleko“ group and every pizza a required „Vrsta kore“, and the QR guest menu
  sends no modifiers (modifiers there are out of scope) — strict rejection would stop guests
  ordering any coffee or pizza. Every seeded required group has a default, which is exactly
  what the POS pre-selects, so applying it keeps guest orders working and priced correctly.
  The group rules run for every catalog product that has groups, even when the request carries
  no modifiers — otherwise a request with no modifiers would bypass them entirely.

## 5. Error handling

- Gateway validation errors → 400 with the existing error shape; the POS shows the existing
  cart error banner.
- A sync event refused by the cloud (e.g. a group rule changed while offline) follows the existing
  outbox retry/"held for manual review" path — unchanged, and logged with the group name.
- A product whose groups fail to load simply has none in the picker (today's behaviour).

## 6. Testing

- **cloud-api (Jest):** `listProducts` returns groups/modifiers, one query per page (assert call
  count), inactive ones filtered; `priceFromCatalog` group rules — one case per rule
  (required / min / max), each rejected by that rule ALONE (tdd-extras #4); sync forwards
  modifiers + note. Mutation-check each rule.
- **site-gateway (Vitest):** v11 → v12 migration on an existing DB keeps rows and adds columns;
  add-item stores modifiers/note and computes the line total with deltas; outbox payload carries
  them; body validation rejects >20 modifiers / >200-char note.
- **pos-web (Vitest + RTL):** `ItemOptionsModal` — default pre-selection, "Dodaj" disabled until
  required groups are met, max-select limit, live price, quick-note chips toggle text; cart line
  renders modifiers and note; product without groups still uses `QuantityModal`, now with the
  note field, and its note reaches `addProduct`.
- **End to end (Docker):** till → gateway → cloud → KDS with "Kapučino, Ovseno, Srednja" +
  note "Bez šećera"; cloud line total equals the till's; KDS card shows modifiers and note.
  Screenshot kept for the docs refresh.

## 6a. Risks and rollout

- **Offline item events can be rejected permanently at sync time, and the gateway outbox has
  no dead-letter or attempt cap.** An item added at the till while WAN is down is priced and
  accepted locally against whatever modifier-group rules the gateway last cached. If a group's
  rules change, or a modifier/group is deactivated, before that event reaches cloud-api, sync
  re-runs the same catalog validation (`OrderService.priceFromCatalog`) and now rejects it —
  permanently, since the till already served the item and there is no "fix and resubmit" path
  for an outbox event. The outbox has no dead-letter queue and no attempt cap today, so a
  rejected event is retried forever, and because outbox delivery for an order is sequential,
  a permanently-failing event blocks every later event for that same order from ever syncing.
  Follow-up owed: poison-event handling (cap attempts, move to a dead-letter table, unblock
  later events of the same order once one is quarantined).
- **A stale till catalog can make the offline total differ from the cloud re-price.** The
  gateway prices modifiers offline using its own cached catalog snapshot (§4.3); if a modifier's
  `priceDeltaMinor` changes on the server after that snapshot was taken, the offline total shown
  to the guest/cashier and printed on the ticket can disagree with the total cloud-api computes
  once the order syncs. This is the same class of risk as any offline-first pricing cache and is
  not new to this feature, but negative deltas make a stale cache more visible: a "Bez sira"
  discount the till still thinks is -5000 but the server has since changed to -3000 changes the
  printed total by a difference a guest can notice, not just a rounding difference.
- **Deploy order is load-bearing: cloud-api → site-gateway (v12) → pos-web.**
  - `cloud-api` first, because `OrderService.priceFromCatalog`'s negative-price guard and the
    modifier group/rule validation it runs must be live before anything sends it modifiers with
    negative deltas — otherwise a sync event validated against an old cloud-api could either be
    rejected by rules the till never saw, or accepted in a shape the new gateway schema (below)
    assumes exists.
  - `site-gateway` (schema v12) second, because its `/orders/:localOrderId/items` route is what
    now accepts a negative `priceDeltaMinor` and stores `modifiers_json`/`note` at all — a
    pos-web build that sends negative deltas or a note field to an un-upgraded gateway gets
    schema-validation 400s from the older route.
  - `pos-web` last, because its `ItemOptionsModal` is the thing that actually lets a cashier pick
    a modifier with a negative delta or type a note; shipping it before the gateway is upgraded
    would surface those 400s to the till mid-shift instead of at deploy time.

## 7. Out of scope

Admin UI to create/edit modifier groups; modifier selection in the QR guest menu; tenant-editable
quick notes; editing modifiers of an item already added (void + re-add as today); modifier
quantities > 1 in the UI.

## 8. Follow-up owed

After features #1, #4, #9 and #2 ship: refresh `materijali/prezentacija.html` and
`materijali/uputstvo.html` with screenshots of every new capability (user requirement,
2026-09-25).
