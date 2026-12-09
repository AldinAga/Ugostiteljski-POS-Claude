# POS Modifiers and Kitchen Notes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A cashier picks modifiers and writes a kitchen note on the POS; both travel through the Site Gateway (also offline) and the sync to cloud-api and appear on the KDS, priced by the cloud exactly as the till showed.

**Architecture:** cloud-api attaches each product's active modifier groups to the catalog list and enforces group rules (applying defaults) inside `OrderService.priceFromCatalog`. The Site Gateway stores modifiers/note on `local_order_items` (SQLite migration v12), prices the line with the same formula as the cloud and forwards them in the `order.item_added.offline` payload, which `SyncService` passes to `addItem`. pos-web gets a pure selection module, an `ItemOptionsModal`, a shared `ItemNoteField`, and renders modifiers/note on cart lines. The KDS already renders both — unchanged.

**Tech Stack:** NestJS + Drizzle + Jest (cloud-api) · Fastify + better-sqlite3 + TypeBox + Vitest (site-gateway) · React + zustand + Vitest (pos-web) · Docker compose stack for the end-to-end check.

**Spec:** `docs/superpowers/specs/2026-09-25-pos-modifiers-and-notes-design.md`

## Global Constraints

- Serbian for user-facing strings, English for code comments; comment the why.
- Money is integer minor units (`*Minor`); never floats.
- Tenant-scope every cloud query; ids from the client are not authorization.
- cloud-api tests need `npm run build --prefix packages/module-registry`, `.../contracts`, `.../entitlement-contracts` first (repo CLAUDE.md).
- Run each app's tests from inside that app: `apps/cloud-api` → `npx jest`; `apps/site-gateway` → `npx vitest run`; `apps/pos-web` → `npx vitest run`.
- Never write source through a shell heredoc (global CLAUDE.md) — use the editor tools.
- `pnpm exec prettier --write <files>` before each commit (on Windows PowerShell call `pnpm.cmd`).
- Quick-note chips, exactly: `Bez luka`, `Bez leda`, `Ljuto`, `Blago`, `Dobro pečeno`, `Alergija`, `Za poneti`. Note max 200 characters. Gateway accepts at most 20 modifiers, each quantity 1–10.
- A group needing a choice (`isRequired` or `minSelect > 0`) with nothing selected gets its `isDefault` modifier(s) server-side; only a group without a default is rejected.
- **Deviation from spec §6 (pos-web RTL):** pos-web has no `@testing-library/react` today. Instead of adding a dependency, all picker logic lives in the pure module `utils/modifierSelection.ts` (Vitest), the cart wiring is tested in `cart.test.ts`, and the rendered dialog is verified end to end in Task 7 (screenshot). The components stay thin wrappers over tested functions.

## Review Focus

1. **QR guest ordering a coffee/pizza (required group, no modifiers sent)** → must still succeed with the default applied (Task 2, test "applies the default of a required group…").
2. **Offline total vs cloud total** — the till shows the gateway total; the cloud must compute the same number for the same selection (Task 4 formula test + Task 7 end-to-end comparison).
3. **Pre-v12 gateway database already holding local items** — migration must keep rows and default `modifiers_json` to `'[]'` (Task 3).
4. **Note with only whitespace / over 200 chars** — POS trims and caps; gateway rejects > 200 (Task 5 `normalizeNote` test, Task 4 route schema).
5. **Product whose groups list is empty** — the POS must keep the plain quantity flow and never block "Dodaj" (Task 5 `isSelectionComplete([])` test).

---

### Task 1: Catalog list carries modifier groups (cloud-api)

**Files:**

- Modify: `apps/cloud-api/src/modules/catalog/catalog.service.ts` (imports; new method after `listProducts`)
- Modify: `apps/cloud-api/src/modules/catalog/catalog.controller.ts` (`listProducts` handler, return statement)
- Test: `apps/cloud-api/src/modules/catalog/catalog.service.spec.ts` (new `describe`)

**Interfaces:**

- Produces: `CatalogService.attachModifierGroups<T extends { id: string }>(tenantId: string, products: T[]): Promise<Array<T & { modifierGroups: CatalogModifierGroup[] }>>` and exported type
  `CatalogModifierGroup = { id: string; name: string; minSelect: number; maxSelect: number; isRequired: boolean; displayOrder: number; modifiers: Array<{ id: string; name: string; priceDeltaMinor: number; isDefault: boolean; displayOrder: number }> }`.
  `GET /catalog/products` items gain `modifierGroups` (possibly `[]`).

- [ ] **Step 1: Write the failing tests** — append inside `describe('CatalogService', …)`:

```ts
describe('attachModifierGroups', () => {
  // select().from().innerJoin().leftJoin().where() -> rows. The harness ignores predicates,
  // which is why active-filtering is done in code (and asserted here), not in SQL.
  function joinDb(rows: Row[]) {
    const chain: any = {
      from: jest.fn(() => chain),
      innerJoin: jest.fn(() => chain),
      leftJoin: jest.fn(() => chain),
      where: jest.fn(() => Promise.resolve(rows)),
    };
    return makeDb({ select: jest.fn(() => chain) });
  }
  const g = (over: Row = {}) => ({
    id: 'g-milk',
    name: 'Mleko',
    minSelect: 1,
    maxSelect: 1,
    isRequired: true,
    displayOrder: 2,
    isActive: true,
    tenantId: 't1',
    ...over,
  });
  const m = (over: Row = {}) => ({
    id: 'm-oat',
    groupId: 'g-milk',
    name: 'Ovseno',
    priceDeltaMinor: 5000,
    isDefault: false,
    displayOrder: 3,
    isActive: true,
    ...over,
  });

  it('attaches active groups with active modifiers, ordered, using ONE query', async () => {
    db = joinDb([
      { productId: 'p1', linkOrder: 2, group: g(), modifier: m() },
      {
        productId: 'p1',
        linkOrder: 2,
        group: g(),
        modifier: m({
          id: 'm-none',
          name: 'Bez mleka',
          priceDeltaMinor: 0,
          isDefault: true,
          displayOrder: 1,
        }),
      },
      {
        productId: 'p1',
        linkOrder: 1,
        group: g({
          id: 'g-size',
          name: 'Veličina',
          minSelect: 0,
          isRequired: false,
          displayOrder: 1,
        }),
        modifier: m({
          id: 'm-l',
          groupId: 'g-size',
          name: 'Velika',
          priceDeltaMinor: 20000,
          displayOrder: 3,
        }),
      },
    ]);
    service = new CatalogService(db);

    const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);

    expect(db.select).toHaveBeenCalledTimes(1);
    expect(p.modifierGroups.map((x) => x.id)).toEqual(['g-size', 'g-milk']);
    expect(p.modifierGroups[1].modifiers.map((x) => x.name)).toEqual(['Bez mleka', 'Ovseno']);
    expect(p.modifierGroups[1]).toMatchObject({ isRequired: true, minSelect: 1, maxSelect: 1 });
  });

  it('drops inactive groups and inactive modifiers', async () => {
    db = joinDb([
      { productId: 'p1', linkOrder: 1, group: g({ isActive: false }), modifier: m() },
      {
        productId: 'p1',
        linkOrder: 2,
        group: g({ id: 'g-x', name: 'Dodaci' }),
        modifier: m({ id: 'm-off', groupId: 'g-x', isActive: false }),
      },
      {
        productId: 'p1',
        linkOrder: 2,
        group: g({ id: 'g-x', name: 'Dodaci' }),
        modifier: m({ id: 'm-on', groupId: 'g-x' }),
      },
    ]);
    service = new CatalogService(db);

    const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);

    expect(p.modifierGroups.map((x) => x.id)).toEqual(['g-x']);
    expect(p.modifierGroups[0].modifiers.map((x) => x.id)).toEqual(['m-on']);
  });

  it('gives a product without groups an empty list and skips the query for an empty page', async () => {
    db = joinDb([]);
    service = new CatalogService(db);

    const [p] = await service.attachModifierGroups('t1', [{ id: 'p-plain' }]);
    expect(p.modifierGroups).toEqual([]);

    db.select.mockClear();
    expect(await service.attachModifierGroups('t1', [])).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('keeps a group whose only modifiers are inactive out of the list (nothing to choose)', async () => {
    db = joinDb([{ productId: 'p1', linkOrder: 1, group: g(), modifier: m({ isActive: false }) }]);
    service = new CatalogService(db);
    const [p] = await service.attachModifierGroups('t1', [{ id: 'p1' }]);
    expect(p.modifierGroups).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify failure**
      Run (in `apps/cloud-api`): `npx jest src/modules/catalog/catalog.service.spec.ts -t attachModifierGroups`
      Expected: FAIL — `service.attachModifierGroups is not a function` (TS error on the missing method).

- [ ] **Step 3: Implement** — in `catalog.service.ts` change the drizzle import to
      `import { and, asc, count, eq, inArray } from 'drizzle-orm';`, add the exported type near the top of the file:

```ts
/** One modifier group as the POS needs it to render the "Stavka" picker. */
export interface CatalogModifierGroup {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  isRequired: boolean;
  displayOrder: number;
  modifiers: Array<{
    id: string;
    name: string;
    priceDeltaMinor: number;
    isDefault: boolean;
    displayOrder: number;
  }>;
}
```

and this method directly after `listProducts`:

```ts
  /**
   * Adds each product's ACTIVE modifier groups (with ACTIVE modifiers) for the POS picker, in one
   * query for the whole page — never one per product. Filtering happens in code rather than in
   * SQL so the unit harness (which ignores predicates) can prove it; the sets are tiny.
   */
  async attachModifierGroups<T extends { id: string }>(
    tenantId: string,
    products: T[]
  ): Promise<Array<T & { modifierGroups: CatalogModifierGroup[] }>> {
    if (products.length === 0) return [];
    const rows: any[] = await this.db
      .select({
        productId: schema.productModifierGroups.productId,
        linkOrder: schema.productModifierGroups.displayOrder,
        group: schema.modifierGroups,
        modifier: schema.modifiers,
      })
      .from(schema.productModifierGroups)
      .innerJoin(schema.modifierGroups, eq(schema.modifierGroups.id, schema.productModifierGroups.groupId))
      .leftJoin(schema.modifiers, eq(schema.modifiers.groupId, schema.modifierGroups.id))
      .where(
        and(
          inArray(schema.productModifierGroups.productId, products.map((p) => p.id)),
          eq(schema.modifierGroups.tenantId, tenantId)
        )
      );

    const byProduct = new Map<string, Map<string, CatalogModifierGroup & { linkOrder: number }>>();
    for (const row of rows) {
      if (!row.group || row.group.isActive === false) continue;
      if (!row.modifier || row.modifier.isActive === false) continue;
      const groups = byProduct.get(row.productId) ?? new Map();
      byProduct.set(row.productId, groups);
      let group = groups.get(row.group.id);
      if (!group) {
        group = {
          id: row.group.id,
          name: row.group.name,
          minSelect: row.group.minSelect,
          maxSelect: row.group.maxSelect,
          isRequired: row.group.isRequired,
          displayOrder: row.group.displayOrder,
          linkOrder: row.linkOrder ?? 0,
          modifiers: [],
        };
        groups.set(row.group.id, group);
      }
      group.modifiers.push({
        id: row.modifier.id,
        name: row.modifier.name,
        priceDeltaMinor: row.modifier.priceDeltaMinor,
        isDefault: row.modifier.isDefault,
        displayOrder: row.modifier.displayOrder,
      });
    }

    return products.map((product) => {
      const groups = [...(byProduct.get(product.id)?.values() ?? [])]
        .sort((a, b) => a.linkOrder - b.linkOrder || a.displayOrder - b.displayOrder)
        .map(({ linkOrder: _linkOrder, ...group }) => ({
          ...group,
          modifiers: [...group.modifiers].sort((a, b) => a.displayOrder - b.displayOrder),
        }));
      return { ...product, modifierGroups: groups };
    });
  }
```

- [ ] **Step 4: Wire the controller** — in `catalog.controller.ts` `listProducts`, replace
      `return { data, meta: { page: currentPage, limit: perPage, total } };` with

```ts
// The POS renders its modifier picker from this list (and caches it for offline use), so the
// groups travel with the page instead of costing one product-detail request per tap.
const withGroups = await this.catalogService.attachModifierGroups(tenantId, data);
return { data: withGroups, meta: { page: currentPage, limit: perPage, total } };
```

- [ ] **Step 5: Run to verify pass** — `npx jest src/modules/catalog` → all pass.
- [ ] **Step 6: Mutation check** (separate commands, read the failure text): (a) delete `if (!row.group || row.group.isActive === false) continue;` → "drops inactive groups" fails; restore. (b) delete the `.sort((a, b) => a.linkOrder …)` call → "attaches active groups…" fails; restore.
- [ ] **Step 7: Commit** — `git add apps/cloud-api/src/modules/catalog && git commit -m "Send each product's modifier groups with the catalog list"` (body: why — POS picker, one query per page).

---

### Task 2: Group rules with defaults, and sync forwards modifiers + note (cloud-api)

**Files:**

- Modify: `apps/cloud-api/src/modules/orders/order.service.ts` (`priceFromCatalog`)
- Modify: `apps/cloud-api/src/modules/sync/sync.service.ts` (`OrderItemAddedOfflinePayload`, `applyOrderItemAddedOffline`)
- Test: `apps/cloud-api/src/modules/orders/order.service.spec.ts` (`capturingTx` + new cases), `apps/cloud-api/src/modules/sync/sync.service.spec.ts`

**Interfaces:**

- Consumes: step-1 `priceFromCatalog(tx, input, product, variant)` and `AddOrderItemInput.modifiers`.
- Produces: sync payload fields `modifiers?: Array<{ modifierId: string; name: string; priceDeltaMinor?: number; quantity?: number }>` and `note?: string | null` (Task 4 writes exactly these).

- [ ] **Step 1: Extend the test harness** — in `capturingTx`, add a `groupRows?: Row[]` option and serve it:

```ts
if (table === schema.modifierGroups) return opts.groupRows ?? [];
```

and in the two existing step-1 tests that attach `g-extras` add
`groupRows: [{ id: 'g-extras', name: 'Dodaci', minSelect: 0, maxSelect: 3, isRequired: false, isActive: true }],`
(without it the group is unknown and the modifier is rejected — correct new behaviour).

- [ ] **Step 2: Write the failing tests** (inside `describe('addItem — server-side pricing (priceSource)')`):

```ts
const MILK = {
  id: 'g-milk',
  name: 'Mleko',
  minSelect: 1,
  maxSelect: 1,
  isRequired: true,
  isActive: true,
};
const milkRows = [
  {
    id: 'm-none',
    groupId: 'g-milk',
    name: 'Bez mleka',
    priceDeltaMinor: 0,
    isDefault: true,
    isActive: true,
  },
  {
    id: 'm-oat',
    groupId: 'g-milk',
    name: 'Ovseno',
    priceDeltaMinor: 50,
    isDefault: false,
    isActive: true,
  },
];
const opts = { tenantId: 't1', priceSource: 'catalog' as const, discountAllowed: false };

it('applies the default of a required group when nothing is selected (QR guest sends no modifiers)', async () => {
  const { tx, captured } = capturingTx({
    modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
    groupRows: [MILK],
    modifierRows: milkRows,
  });
  service = new OrderService(makeDb(tx));
  await service.addItem(
    'order-1',
    { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
    opts
  );
  expect(captured.modifiers).toEqual([
    expect.objectContaining({ modifierId: 'm-none', name: 'Bez mleka' }),
  ]);
});

it('rejects a required group that has no default when nothing is selected', async () => {
  const { tx } = capturingTx({
    modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
    groupRows: [MILK],
    modifierRows: milkRows.map((r) => ({ ...r, isDefault: false })),
  });
  service = new OrderService(makeDb(tx));
  await expect(
    service.addItem(
      'order-1',
      { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
      opts
    )
  ).rejects.toThrow(/„Mleko“: obavezan izbor/);
});

it('rejects fewer than minSelect (min rule alone: group not required, has no default)', async () => {
  const { tx } = capturingTx({
    modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-x' }],
    groupRows: [
      { id: 'g-x', name: 'Dodaci', minSelect: 2, maxSelect: 3, isRequired: false, isActive: true },
    ],
    modifierRows: [
      {
        id: 'm-a',
        groupId: 'g-x',
        name: 'A',
        priceDeltaMinor: 0,
        isDefault: false,
        isActive: true,
      },
      {
        id: 'm-b',
        groupId: 'g-x',
        name: 'B',
        priceDeltaMinor: 0,
        isDefault: false,
        isActive: true,
      },
    ],
  });
  service = new OrderService(makeDb(tx));
  await expect(
    service.addItem(
      'order-1',
      {
        productId: 'p-1',
        productName: 'x',
        quantity: 1,
        unitPriceMinor: 1,
        modifiers: [{ modifierId: 'm-a', name: 'A' }],
      },
      opts
    )
  ).rejects.toThrow(/„Dodaci“: izaberite najmanje 2/);
});

it('rejects more than maxSelect', async () => {
  const { tx } = capturingTx({
    modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
    groupRows: [MILK],
    modifierRows: milkRows,
  });
  service = new OrderService(makeDb(tx));
  await expect(
    service.addItem(
      'order-1',
      {
        productId: 'p-1',
        productName: 'x',
        quantity: 1,
        unitPriceMinor: 1,
        modifiers: [
          { modifierId: 'm-none', name: 'a' },
          { modifierId: 'm-oat', name: 'b' },
        ],
      },
      opts
    )
  ).rejects.toThrow(/„Mleko“: najviše 1/);
});

it('ignores an inactive required group (no default applied, no rejection)', async () => {
  const { tx, captured } = capturingTx({
    modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
    groupRows: [{ ...MILK, isActive: false }],
    modifierRows: milkRows,
  });
  service = new OrderService(makeDb(tx));
  await service.addItem(
    'order-1',
    { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
    opts
  );
  expect(captured.modifiers).toBeUndefined();
  expect(captured.item?.productName).toBe('Pica'); // stored — the assertion above is not vacuous
});
```

In `sync.service.spec.ts`, extend `itemEventDto`'s payload in a NEW test (copy the DTO and add fields):

```ts
it('forwards modifiers and the kitchen note to OrderService.addItem', async () => {
  const chain = makeInsertChain([{ id: 'row-1' }]);
  db.insert.mockReturnValueOnce({ values: chain.values });
  const dto = {
    ...itemEventDto,
    eventId: '0f1c6d3a-9d0e-4b0b-9b1e-000000000077',
    payload: {
      ...(itemEventDto.payload as any),
      modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 50, quantity: 1 }],
      note: 'Bez šećera',
    },
  };
  await service.ingestEvent(AUTHENTICATED_TENANT, dto as any);
  expect(orderService.addItem).toHaveBeenCalledWith(
    'client-order-uuid-1',
    expect.objectContaining({
      modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', quantity: 1 }],
      note: 'Bez šećera',
    }),
    expect.objectContaining({ priceSource: 'catalog' })
  );
});
```

- [ ] **Step 3: Run to verify failure** — `npx jest src/modules/orders/order.service.spec.ts src/modules/sync/sync.service.spec.ts` → the new cases FAIL (default not applied, messages missing, sync drops fields).

- [ ] **Step 4: Implement `priceFromCatalog` group rules** — replace the whole `let modifiers …; if (input.modifiers?.length) { … }` block with:

```ts
// Group rules run for EVERY catalog product that has groups, even when the request carries
// no modifiers — otherwise sending nothing would bypass them. A group that needs a choice and
// got none takes its default: the QR guest menu sends no modifiers and every seeded coffee /
// pizza has a required group (see the spec's §4.4 note).
const requested = input.modifiers ?? [];
if (requested.some((m) => !m.modifierId)) {
  throw new BadRequestException('Modifikator mora postojati u katalogu (nedostaje modifierId)');
}
const links = await tx
  .select()
  .from(schema.productModifierGroups)
  .where(eq(schema.productModifierGroups.productId, product.id));
const groupIds: string[] = links.map((link: any) => link.groupId);
const groups: any[] = groupIds.length
  ? (
      await tx
        .select()
        .from(schema.modifierGroups)
        .where(inArray(schema.modifierGroups.id, groupIds))
    ).filter((g: any) => g.isActive !== false)
  : [];
const activeGroupIds = groups.map((g) => g.id);
const rows: any[] = activeGroupIds.length
  ? (
      await tx
        .select()
        .from(schema.modifiers)
        .where(inArray(schema.modifiers.groupId, activeGroupIds))
    ).filter((row: any) => row.isActive !== false)
  : [];
const byId = new Map(rows.map((row) => [row.id, row]));

const picked = new Map<string, Array<{ row: any; quantity: number }>>();
for (const m of requested) {
  const row = byId.get(m.modifierId as string);
  if (!row) {
    throw new BadRequestException(
      `Modifikator ${m.modifierId} ne postoji za artikal „${product.name}“`
    );
  }
  const list = picked.get(row.groupId) ?? [];
  list.push({ row, quantity: m.quantity ?? 1 });
  picked.set(row.groupId, list);
}

const modifiers: NonNullable<AddOrderItemInput['modifiers']> = [];
for (const group of groups) {
  let choices = picked.get(group.id) ?? [];
  const needsChoice = group.isRequired || group.minSelect > 0;
  if (choices.length === 0 && needsChoice) {
    const defaults = rows
      .filter((row) => row.groupId === group.id && row.isDefault)
      .slice(0, Math.max(group.minSelect, 1));
    if (defaults.length === 0) {
      throw new BadRequestException(`„${group.name}“: obavezan izbor`);
    }
    choices = defaults.map((row) => ({ row, quantity: 1 }));
  }
  const count = choices.reduce((sum, c) => sum + c.quantity, 0);
  if (count < group.minSelect) {
    throw new BadRequestException(`„${group.name}“: izaberite najmanje ${group.minSelect}`);
  }
  if (count > group.maxSelect) {
    throw new BadRequestException(`„${group.name}“: najviše ${group.maxSelect}`);
  }
  for (const { row, quantity } of choices) {
    modifiers.push({
      modifierId: row.id,
      groupId: row.groupId,
      name: row.name,
      priceDeltaMinor: row.priceDeltaMinor,
      quantity,
    });
  }
}
```

and in the `return { … }` of `priceFromCatalog` use `modifiers: modifiers.length ? modifiers : undefined,`. Update the doc comment's "Out of scope" sentence: remove "and modifier-group min/max rules".

- [ ] **Step 5: Implement sync forwarding** — in `sync.service.ts`, add to `OrderItemAddedOfflinePayload`:

```ts
  /** Since v12 of the Site Gateway (POS modifiers): informational numbers — addItem re-prices
   * every modifier from the catalog (priceSource 'catalog'). */
  modifiers?: Array<{ modifierId: string; name: string; priceDeltaMinor?: number; quantity?: number }>;
  note?: string | null;
```

and in `applyOrderItemAddedOffline`'s `addItem` input object add:

```ts
          modifiers: payload.modifiers?.map((m) => ({
            modifierId: m.modifierId,
            name: m.name,
            quantity: m.quantity ?? 1,
          })),
          note: payload.note ?? undefined,
```

- [ ] **Step 6: Run** — `npx jest src/modules/orders src/modules/sync` and `npx jest --config test/jest-e2e.json src/modules/orders` → all pass.
- [ ] **Step 7: Mutation check** (separate commands; each must fail the named test): remove the defaults block (keep the throw) → "applies the default…" fails; change `count < group.minSelect` to `false` → "fewer than minSelect" fails; change `count > group.maxSelect` to `false` → "more than maxSelect" fails; drop `.filter((g: any) => g.isActive !== false)` → "ignores an inactive required group" fails; drop `note:` in sync → sync test fails.
- [ ] **Step 8: Commit** — `git add apps/cloud-api/src/modules/orders apps/cloud-api/src/modules/sync && git commit -m "Enforce modifier-group rules with defaults and sync modifiers and notes"`.

---

### Task 3: Gateway SQLite migration v12 (site-gateway)

**Files:**

- Modify: `apps/site-gateway/src/database/migrate.ts` (`SCHEMA_VERSION`, `applyAlterSteps`)
- Modify: `apps/site-gateway/src/database/schema.sql` (`CREATE TABLE IF NOT EXISTS local_order_items`)
- Test: `apps/site-gateway/src/database/migrate.test.ts` (new)

**Interfaces:**

- Produces: columns `local_order_items.modifiers_json TEXT NOT NULL DEFAULT '[]'` and `local_order_items.note TEXT`.

- [ ] **Step 1: Write the failing test** — create `migrate.test.ts`:

```ts
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';

const columns = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

describe('runMigrations v12 — local_order_items modifiers/note', () => {
  it('creates the columns on a fresh database', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(columns(db, 'local_order_items')).toEqual(
      expect.arrayContaining(['modifiers_json', 'note'])
    );
    db.close();
  });

  it('adds the columns to a v11 database and keeps existing rows, defaulting modifiers to []', () => {
    const db = new Database(':memory:');
    // A v11 gateway: version row + the pre-v12 local_order_items shape with one item in it.
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (11);
             CREATE TABLE local_order_items (
               id TEXT PRIMARY KEY, local_order_id TEXT NOT NULL, product_id TEXT,
               product_name TEXT NOT NULL, quantity INTEGER NOT NULL,
               unit_price_minor INTEGER NOT NULL, line_total_minor INTEGER NOT NULL,
               status TEXT NOT NULL DEFAULT 'pending', kitchen_station TEXT, employee_id TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
             VALUES ('item-1', 'order-1', 'Espresso', 1, 18000, 18000);`);

    runMigrations(db);

    const row = db.prepare('SELECT * FROM local_order_items WHERE id = ?').get('item-1') as any;
    expect(row.product_name).toBe('Espresso');
    expect(row.modifiers_json).toBe('[]');
    expect(row.note).toBeNull();
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(12);
    db.close();
  });
});
```

- [ ] **Step 2: Run** (in `apps/site-gateway`): `npx vitest run src/database/migrate.test.ts` → FAIL (no columns / version 11).
- [ ] **Step 3: Implement** — `SCHEMA_VERSION = 12;` and append inside `applyAlterSteps` after the v11 block:

```ts
if (fromVersion > 0 && fromVersion < 12 && tableExistsSync(db, 'local_order_items')) {
  // v11 -> v12: POS modifiers and kitchen notes travel through the local-first add-item path
  // (docs/superpowers/specs/2026-09-25-pos-modifiers-and-notes-design.md). Existing items had
  // none, so '[]' is their true value, not a placeholder.
  addColumnIfMissing(
    db,
    'local_order_items',
    'modifiers_json',
    `modifiers_json TEXT NOT NULL DEFAULT '[]'`
  );
  addColumnIfMissing(db, 'local_order_items', 'note', 'note TEXT');
}
```

In `schema.sql`, inside `CREATE TABLE IF NOT EXISTS local_order_items (…)`, after `employee_id TEXT,` add:

```sql
  modifiers_json TEXT NOT NULL DEFAULT '[]', -- [{modifierId,name,priceDeltaMinor,quantity}] (v12)
  note TEXT,                                 -- kitchen note from the till (v12)
```

- [ ] **Step 4: Run** — `npx vitest run` (whole gateway suite) → all pass.
- [ ] **Step 5: Commit** — `git add apps/site-gateway/src/database && git commit -m "Add modifiers and note columns to gateway local order items (schema v12)"`.

---

### Task 4: Gateway add-item stores, prices and forwards modifiers + note (site-gateway)

**Files:**

- Modify: `apps/site-gateway/src/components/orders/local-order.service.ts` (`LocalOrderItemRow`, `AddLocalOrderItemInput`, `addItem`)
- Modify: `apps/site-gateway/src/components/orders/order-routes.ts` (add-item body schema + call; `toOrderResponse` items)
- Test: `apps/site-gateway/src/components/orders/local-order.service.test.ts`

**Interfaces:**

- Consumes: Task 3 columns.
- Produces: `AddLocalOrderItemInput.modifiers?: LocalItemModifier[]`, `.note?: string` with
  `export interface LocalItemModifier { modifierId: string; name: string; priceDeltaMinor: number; quantity: number }`;
  outbox payload fields `modifiers` and `note` (Task 2 reads them); order response items gain
  `modifiers: LocalItemModifier[]` and `note: string | null` (Task 5 reads them).

- [ ] **Step 1: Write the failing tests** — in `local-order.service.test.ts` (use the file's existing pattern: `const service = new LocalOrderService(db, logger); const order = service.createOrder(baseInput());`):

```ts
describe('addItem — modifiers and note (v12)', () => {
  it('stores modifiers and note and prices the line like the cloud: (unit + Σ delta×qty) × quantity', () => {
    const service = new LocalOrderService(db, logger);
    const { order } = service.createOrder(baseInput());
    const result = service.addItem(order.id, {
      productId: 'p-cap',
      productName: 'Kapučino',
      quantity: 2,
      unitPriceMinor: 25000,
      modifiers: [
        { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
        { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
      ],
      note: 'Bez šećera',
    })!;
    const item = result.items[0];
    expect(item.line_total_minor).toBe((25000 + 5000 + 10000) * 2);
    expect(JSON.parse(item.modifiers_json)).toEqual([
      { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
      { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
    ]);
    expect(item.note).toBe('Bez šećera');
  });

  it('carries modifiers and note in the order.item_added.offline outbox payload', () => {
    const service = new LocalOrderService(db, logger);
    const { order } = service.createOrder(baseInput());
    service.addItem(order.id, {
      productName: 'Kapučino',
      quantity: 1,
      unitPriceMinor: 25000,
      modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
      note: 'Bez šećera',
    });
    const row = db
      .prepare(`SELECT payload FROM outbox WHERE event_type = 'order.item_added.offline'`)
      .get() as { payload: string };
    const payload = JSON.parse(row.payload);
    expect(payload.modifiers).toEqual([
      { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
    ]);
    expect(payload.note).toBe('Bez šećera');
  });

  it('keeps an item without modifiers exactly as before (empty list, null note, plain total)', () => {
    const service = new LocalOrderService(db, logger);
    const { order } = service.createOrder(baseInput());
    const item = service.addItem(order.id, {
      productName: 'Espresso',
      quantity: 3,
      unitPriceMinor: 18000,
    })!.items[0];
    expect(item.line_total_minor).toBe(54000);
    expect(item.modifiers_json).toBe('[]');
    expect(item.note).toBeNull();
  });
});
```

(If `createOrder` in this file returns the order directly rather than `{ order }`, adapt the destructuring to the existing tests in the same file — read two of them first.)

- [ ] **Step 2: Run** — `npx vitest run src/components/orders/local-order.service.test.ts` → FAIL (TS: unknown `modifiers`/`note`).
- [ ] **Step 3: Implement the service** — in `local-order.service.ts`:
      add to `LocalOrderItemRow`: `modifiers_json: string;` and `note: string | null;`; add the exported `LocalItemModifier` interface; add to `AddLocalOrderItemInput`: `modifiers?: LocalItemModifier[];` and `note?: string;`. In `addItem` replace the `lineTotalMinor` line and extend the payload/insert:

```ts
const modifiers = input.modifiers ?? [];
const note = input.note?.trim() ? input.note.trim() : null;
// Same formula as cloud-api's calculateOrderItemTotals (minus tax/discount, which the till
// never sends): the total the cashier sees offline must equal what the cloud computes.
const modifierDeltaMinor = modifiers.reduce((sum, m) => sum + m.priceDeltaMinor * m.quantity, 0);
const lineTotalMinor = input.quantity * (input.unitPriceMinor + modifierDeltaMinor);
```

add to `outboxPayload`: `modifiers,` and `note,`; change the INSERT to

```ts
`INSERT INTO local_order_items (
             id, local_order_id, product_id, product_name, quantity, unit_price_minor,
             line_total_minor, status, kitchen_station, employee_id, modifiers_json, note
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`;
```

and append `JSON.stringify(modifiers), note` to its `.run(…)` arguments.

- [ ] **Step 4: Implement the route** — in `order-routes.ts` add-item body `Type.Object({…})`, add:

```ts
            modifiers: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    modifierId: Type.String({ minLength: 1, maxLength: 64 }),
                    name: Type.String({ minLength: 1, maxLength: 150 }),
                    priceDeltaMinor: Type.Integer({ minimum: 0 }),
                    quantity: Type.Integer({ minimum: 1, maximum: 10 }),
                  },
                  { additionalProperties: false }
                ),
                { maxItems: 20 }
              )
            ),
            note: Type.Optional(Type.String({ maxLength: 200 })),
```

add `modifiers?: LocalItemModifier[]; note?: string;` to the handler's `body` type (import `type LocalItemModifier`), pass `modifiers: body.modifiers, note: body.note,` into `localOrderService.addItem`, and in `toOrderResponse`'s item mapping add:

```ts
      modifiers: JSON.parse(item.modifiers_json || '[]'),
      note: item.note,
```

- [ ] **Step 5: Run** — `npx vitest run` → all pass; `npx tsc --noEmit -p tsconfig.json` → 0 errors.
- [ ] **Step 6: Mutation check** — replace `modifierDeltaMinor` in the total with `0` → first test fails; drop `note,` from the payload → second test fails.
- [ ] **Step 7: Commit** — `git add apps/site-gateway/src/components/orders && git commit -m "Carry POS modifiers and kitchen notes through the gateway add-item path"`.

---

### Task 5: pos-web data layer — selection logic, catalog types, cart (pos-web)

**Files:**

- Create: `apps/pos-web/src/utils/modifierSelection.ts`
- Create: `apps/pos-web/src/utils/modifierSelection.test.ts`
- Modify: `apps/pos-web/src/stores/catalog.ts` (`Product` type)
- Modify: `apps/pos-web/src/stores/cart.ts` (`CartItem`, `OrderResponse`, `mapOrder`, `addProduct`)
- Test: `apps/pos-web/src/stores/cart.test.ts`

**Interfaces:**

- Consumes: catalog `modifierGroups` (Task 1), gateway item `modifiers`/`note` (Task 4).
- Produces (used by Task 6):
  - `export interface ProductModifierGroup` (same fields as `CatalogModifierGroup`), `Product.modifierGroups?: ProductModifierGroup[]`
  - `export type Selection = Record<string, string[]>` (groupId → modifier ids)
  - `initialSelection(groups: ProductModifierGroup[]): Selection`
  - `toggleModifier(groups, selection, groupId, modifierId): Selection`
  - `unmetGroups(groups, selection): string[]` (group ids) and `isSelectionComplete(groups, selection): boolean`
  - `selectedModifiers(groups, selection): SelectedModifier[]` where `SelectedModifier = { modifierId: string; name: string; priceDeltaMinor: number; quantity: 1 }`
  - `unitPriceWithModifiers(basePriceMinor: number, selected: SelectedModifier[]): number`
  - `QUICK_NOTES: readonly string[]`, `toggleQuickNote(note: string, chip: string): string`, `normalizeNote(note: string): string | undefined`
  - `CartItem.modifiers: Array<{ name: string; priceDeltaMinor: number }>`, `CartItem.note: string | null`
  - `addProduct(product, quantity, employeeId, options?: { modifiers?: SelectedModifier[]; note?: string })`

- [ ] **Step 1: Write the failing tests** — create `modifierSelection.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  QUICK_NOTES,
  initialSelection,
  isSelectionComplete,
  normalizeNote,
  selectedModifiers,
  toggleModifier,
  toggleQuickNote,
  unitPriceWithModifiers,
  unmetGroups,
} from './modifierSelection';
import type { ProductModifierGroup } from '@/stores/catalog';

const milk: ProductModifierGroup = {
  id: 'g-milk',
  name: 'Mleko',
  minSelect: 1,
  maxSelect: 1,
  isRequired: true,
  displayOrder: 2,
  modifiers: [
    { id: 'm-none', name: 'Bez mleka', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
    { id: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, isDefault: false, displayOrder: 3 },
  ],
};
const extras: ProductModifierGroup = {
  id: 'g-x',
  name: 'Dodaci',
  minSelect: 0,
  maxSelect: 2,
  isRequired: false,
  displayOrder: 4,
  modifiers: [
    { id: 'm-a', name: 'Kačkavalj', priceDeltaMinor: 15000, isDefault: false, displayOrder: 1 },
    { id: 'm-b', name: 'Šunka', priceDeltaMinor: 12000, isDefault: false, displayOrder: 2 },
    { id: 'm-c', name: 'Masline', priceDeltaMinor: 8000, isDefault: false, displayOrder: 3 },
  ],
};

describe('modifierSelection', () => {
  it('pre-selects the default of a required group and nothing in optional groups', () => {
    expect(initialSelection([milk, extras])).toEqual({ 'g-milk': ['m-none'], 'g-x': [] });
  });

  it('falls back to the first modifier when a required group has no default', () => {
    const noDefault = {
      ...milk,
      modifiers: milk.modifiers.map((m) => ({ ...m, isDefault: false })),
    };
    expect(initialSelection([noDefault])).toEqual({ 'g-milk': ['m-none'] });
  });

  it('single-select groups replace the choice; multi-select toggles up to maxSelect', () => {
    let s = initialSelection([milk, extras]);
    s = toggleModifier([milk, extras], s, 'g-milk', 'm-oat');
    expect(s['g-milk']).toEqual(['m-oat']);
    s = toggleModifier([milk, extras], s, 'g-x', 'm-a');
    s = toggleModifier([milk, extras], s, 'g-x', 'm-b');
    s = toggleModifier([milk, extras], s, 'g-x', 'm-c'); // over max — ignored
    expect(s['g-x']).toEqual(['m-a', 'm-b']);
    s = toggleModifier([milk, extras], s, 'g-x', 'm-a'); // toggle off
    expect(s['g-x']).toEqual(['m-b']);
  });

  it('reports unmet required/min groups and completeness', () => {
    const empty = { 'g-milk': [], 'g-x': [] };
    expect(unmetGroups([milk, extras], empty)).toEqual(['g-milk']);
    expect(isSelectionComplete([milk, extras], empty)).toBe(false);
    expect(isSelectionComplete([milk, extras], initialSelection([milk, extras]))).toBe(true);
    expect(isSelectionComplete([], {})).toBe(true); // product without groups never blocks "Dodaj"
  });

  it('builds the selected modifiers in group order and prices the unit', () => {
    let s = initialSelection([milk, extras]);
    s = toggleModifier([milk, extras], s, 'g-milk', 'm-oat');
    s = toggleModifier([milk, extras], s, 'g-x', 'm-a');
    const selected = selectedModifiers([milk, extras], s);
    expect(selected.map((m) => m.name)).toEqual(['Ovseno', 'Kačkavalj']);
    expect(unitPriceWithModifiers(25000, selected)).toBe(25000 + 5000 + 15000);
  });

  it('quick notes toggle in and out of the note text; the note is trimmed and capped at 200', () => {
    expect(QUICK_NOTES).toEqual([
      'Bez luka',
      'Bez leda',
      'Ljuto',
      'Blago',
      'Dobro pečeno',
      'Alergija',
      'Za poneti',
    ]);
    let note = toggleQuickNote('', 'Bez luka');
    note = toggleQuickNote(note, 'Ljuto');
    expect(note).toBe('Bez luka, Ljuto');
    expect(toggleQuickNote(note, 'Bez luka')).toBe('Ljuto');
    expect(normalizeNote('   ')).toBeUndefined();
    expect(normalizeNote('  Bez šećera ')).toBe('Bez šećera');
    expect(normalizeNote('x'.repeat(250))).toHaveLength(200);
  });
});
```

and in `cart.test.ts`, add (next to the existing "calls the gateway…" test, reusing its `product`, `gatewayPostMock` and setup):

```ts
it('sends selected modifiers and the note to the gateway and maps them onto the cart line', async () => {
  useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
  gatewayPostMock.mockResolvedValueOnce({
    id: 'order-1',
    revision: 4,
    status: 'open',
    currency: 'RSD',
    totalMinor: 30000,
    items: [
      {
        id: 'item-9',
        productId: 'prod-1',
        productName: 'Espresso',
        quantity: 1,
        unitPriceMinor: 25000,
        lineTotalMinor: 30000,
        status: 'pending',
        modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
        note: 'Bez šećera',
      },
    ],
  });

  await useCartStore.getState().addProduct(product, 1, 'emp-1', {
    modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
    note: 'Bez šećera',
  });

  expect(gatewayPostMock).toHaveBeenCalledWith(
    '/orders/order-1/items',
    expect.objectContaining({
      modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
      note: 'Bez šećera',
    })
  );
  const line = useCartStore.getState().items[0];
  expect(line.modifiers).toEqual([{ name: 'Ovseno', priceDeltaMinor: 5000 }]);
  expect(line.note).toBe('Bez šećera');
});

it('omits modifiers and note entirely when none were chosen (payload unchanged for plain items)', async () => {
  useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
  gatewayPostMock.mockResolvedValueOnce({
    id: 'order-1',
    revision: 4,
    status: 'open',
    currency: 'RSD',
    totalMinor: 0,
    items: [],
  });
  await useCartStore.getState().addProduct(product, 1, 'emp-1');
  const body = gatewayPostMock.mock.calls.at(-1)![1];
  expect(body).not.toHaveProperty('modifiers');
  expect(body).not.toHaveProperty('note');
});
```

- [ ] **Step 2: Run** (in `apps/pos-web`): `npx vitest run src/utils/modifierSelection.test.ts src/stores/cart.test.ts` → FAIL (module missing, extra arg).
- [ ] **Step 3: Implement types** — in `catalog.ts`:

```ts
/** A product's modifier group as sent by GET /catalog/products (cloud-api attachModifierGroups). */
export interface ProductModifierGroup {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  isRequired: boolean;
  displayOrder: number;
  modifiers: Array<{
    id: string;
    name: string;
    priceDeltaMinor: number;
    isDefault: boolean;
    displayOrder: number;
  }>;
}
```

and add `modifierGroups?: ProductModifierGroup[];` to `Product`. Export `ProductModifierGroup` from `stores/index.ts` next to `Product` (follow that file's export style).

- [ ] **Step 4: Implement `modifierSelection.ts`:**

```ts
import type { ProductModifierGroup } from '@/stores/catalog';

/** groupId -> selected modifier ids. Pure data so the picker logic is testable without a DOM. */
export type Selection = Record<string, string[]>;

export interface SelectedModifier {
  modifierId: string;
  name: string;
  priceDeltaMinor: number;
  quantity: 1;
}

export const QUICK_NOTES = [
  'Bez luka',
  'Bez leda',
  'Ljuto',
  'Blago',
  'Dobro pečeno',
  'Alergija',
  'Za poneti',
] as const;

const NOTE_MAX = 200;
const needsChoice = (g: ProductModifierGroup) => g.isRequired || g.minSelect > 0;

/** Mirrors the server: a group that needs a choice starts on its default (else its first option). */
export function initialSelection(groups: ProductModifierGroup[]): Selection {
  const selection: Selection = {};
  for (const group of groups) {
    const fallback = group.modifiers.find((m) => m.isDefault) ?? group.modifiers[0];
    selection[group.id] = needsChoice(group) && fallback ? [fallback.id] : [];
  }
  return selection;
}

export function toggleModifier(
  groups: ProductModifierGroup[],
  selection: Selection,
  groupId: string,
  modifierId: string
): Selection {
  const group = groups.find((g) => g.id === groupId);
  if (!group) return selection;
  const current = selection[groupId] ?? [];
  let next: string[];
  if (group.maxSelect <= 1) {
    // Single choice: tapping the selected one clears it only when the group may be empty.
    next = current[0] === modifierId && !needsChoice(group) ? [] : [modifierId];
  } else if (current.includes(modifierId)) {
    next = current.filter((id) => id !== modifierId);
  } else {
    next = current.length >= group.maxSelect ? current : [...current, modifierId];
  }
  return { ...selection, [groupId]: next };
}

export function unmetGroups(groups: ProductModifierGroup[], selection: Selection): string[] {
  return groups
    .filter((g) => (selection[g.id]?.length ?? 0) < Math.max(g.minSelect, g.isRequired ? 1 : 0))
    .map((g) => g.id);
}

export function isSelectionComplete(groups: ProductModifierGroup[], selection: Selection): boolean {
  return unmetGroups(groups, selection).length === 0;
}

export function selectedModifiers(
  groups: ProductModifierGroup[],
  selection: Selection
): SelectedModifier[] {
  const result: SelectedModifier[] = [];
  for (const group of groups) {
    for (const id of selection[group.id] ?? []) {
      const modifier = group.modifiers.find((m) => m.id === id);
      if (modifier) {
        result.push({
          modifierId: modifier.id,
          name: modifier.name,
          priceDeltaMinor: modifier.priceDeltaMinor,
          quantity: 1,
        });
      }
    }
  }
  return result;
}

export function unitPriceWithModifiers(
  basePriceMinor: number,
  selected: SelectedModifier[]
): number {
  return basePriceMinor + selected.reduce((sum, m) => sum + m.priceDeltaMinor * m.quantity, 0);
}

/** Quick notes are plain text in the note, comma-separated, so the cashier can still edit them. */
export function toggleQuickNote(note: string, chip: string): string {
  const parts = note
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const next = parts.includes(chip) ? parts.filter((p) => p !== chip) : [...parts, chip];
  return next.join(', ');
}

export function normalizeNote(note: string): string | undefined {
  const trimmed = note.trim();
  return trimmed ? trimmed.slice(0, NOTE_MAX) : undefined;
}
```

- [ ] **Step 5: Implement the cart** — in `cart.ts`: import `type { SelectedModifier } from '@/utils/modifierSelection'`; add to `CartItem`: `modifiers: Array<{ name: string; priceDeltaMinor: number }>;` and `note: string | null;`; add to `OrderResponse.items[]`: `modifiers?: Array<{ name: string; priceDeltaMinor: number }>;` and `note?: string | null;`; in `mapOrder` add
      `modifiers: (item.modifiers ?? []).map((m) => ({ name: m.name, priceDeltaMinor: m.priceDeltaMinor })),` and `note: item.note ?? null,`;
      change the `addProduct` signature in `CartState` and the implementation to
      `addProduct: (product: Product, quantity: number, employeeId: string, options?: { modifiers?: SelectedModifier[]; note?: string }) => Promise<void>;`
      and the gateway body to:

```ts
const order = await gatewayClient.post<OrderResponse>(`/orders/${orderId}/items`, {
  id: newIdempotencyKey(),
  productId: product.id,
  productName: product.name,
  quantity,
  unitPriceMinor: product.basePriceMinor,
  employeeId,
  // Omitted (not sent empty) for plain items so their request is byte-for-byte unchanged.
  ...(options?.modifiers?.length ? { modifiers: options.modifiers } : {}),
  ...(options?.note ? { note: options.note } : {}),
});
```

(The cloud response for cloud-direct reads — `GET /orders/:id` via `apiClient` — already returns `modifiers` with `name`/`priceDeltaMinor` and `note` per item, so `mapOrder` covers both sources.)

- [ ] **Step 6: Run** — `npx vitest run` (whole pos-web suite) → all pass; `npx tsc --noEmit -p tsconfig.json` → 0 errors.
- [ ] **Step 7: Mutation check** — in `unmetGroups` drop the `g.isRequired ? 1 : 0` term (use `g.minSelect`) and in `toggleModifier` drop the `current.length >= group.maxSelect ? current :` guard → the related tests fail; restore.
- [ ] **Step 8: Commit** — `git add apps/pos-web/src/utils/modifierSelection.* apps/pos-web/src/stores && git commit -m "Add POS modifier selection logic and carry modifiers and notes in the cart"`.

---

### Task 6: pos-web UI — "Stavka" dialog, note field, cart lines (pos-web)

**Files:**

- Create: `apps/pos-web/src/components/ItemNoteField.tsx`
- Create: `apps/pos-web/src/components/ItemOptionsModal.tsx`
- Modify: `apps/pos-web/src/components/QuantityModal.tsx` (note field; `onConfirm(quantity, note?)`)
- Modify: `apps/pos-web/src/components/index.ts` (exports — follow existing style)
- Modify: `apps/pos-web/src/routes/OrdersPage.tsx` (open the right dialog; pass options; render modifiers/note on cart lines)
- Modify: `apps/pos-web/src/styles/index.css` (append a "Stavka dialog" block)

**Interfaces:**

- Consumes: everything Task 5 produces.
- Produces: `ItemOptionsModal` props `{ product: Product; onConfirm: (quantity: number, options: { modifiers: SelectedModifier[]; note?: string }) => void | Promise<void>; onCancel: () => void; isSubmitting?: boolean }`; `ItemNoteField` props `{ value: string; onChange: (value: string) => void; disabled?: boolean }`; `QuantityModal.onConfirm: (quantity: number, note?: string) => void | Promise<void>`.

- [ ] **Step 1: `ItemNoteField.tsx`:**

```tsx
import { QUICK_NOTES, toggleQuickNote } from '@/utils/modifierSelection';

interface ItemNoteFieldProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

/** Quick-note chips plus free text; the chips write into the same text so both stay editable. */
export function ItemNoteField({ value, onChange, disabled }: ItemNoteFieldProps) {
  const active = value.split(',').map((p) => p.trim());
  return (
    <div className="item-note">
      <span className="item-section-title">Napomena za kuhinju</span>
      <div className="item-chips" role="group" aria-label="Brze napomene">
        {QUICK_NOTES.map((chip) => (
          <button
            key={chip}
            type="button"
            className={`item-chip${active.includes(chip) ? ' item-chip--on' : ''}`}
            aria-pressed={active.includes(chip)}
            disabled={disabled}
            onClick={() => onChange(toggleQuickNote(value, chip))}
          >
            {chip}
          </button>
        ))}
      </div>
      <input
        className="item-note-input"
        type="text"
        maxLength={200}
        placeholder="Npr. bez šećera"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-label="Napomena za kuhinju"
      />
    </div>
  );
}
```

- [ ] **Step 2: `ItemOptionsModal.tsx`** — reuse `QuantityModal`'s stepper markup/classes (`quantity-stepper`, `quantity-step-button`, `quantity-display`) and its re-entrancy latch pattern:

```tsx
import { useMemo, useRef, useState } from 'react';
import type { Product } from '@/stores';
import { formatMinor } from '@/utils/money';
import {
  initialSelection,
  isSelectionComplete,
  normalizeNote,
  selectedModifiers,
  toggleModifier,
  unitPriceWithModifiers,
  unmetGroups,
  type SelectedModifier,
} from '@/utils/modifierSelection';
import { ItemNoteField } from './ItemNoteField';
import { TouchButton } from './TouchButton';

interface ItemOptionsModalProps {
  product: Product;
  onConfirm: (
    quantity: number,
    options: { modifiers: SelectedModifier[]; note?: string }
  ) => void | Promise<void>;
  onCancel: () => void;
  isSubmitting?: boolean;
}

const MAX_QUANTITY = 999;

export function ItemOptionsModal({
  product,
  onConfirm,
  onCancel,
  isSubmitting,
}: ItemOptionsModalProps) {
  const groups = product.modifierGroups ?? [];
  const [selection, setSelection] = useState(() => initialSelection(groups));
  const [quantity, setQuantity] = useState(1);
  const [note, setNote] = useState('');
  const [triedConfirm, setTriedConfirm] = useState(false);

  const selected = useMemo(() => selectedModifiers(groups, selection), [groups, selection]);
  const unmet = unmetGroups(groups, selection);
  const complete = isSelectionComplete(groups, selection);
  const total = unitPriceWithModifiers(product.basePriceMinor, selected) * quantity;

  // Same double-tap latch as QuantityModal (see its comment).
  const confirming = useRef(false);
  function handleConfirm() {
    if (!complete) {
      setTriedConfirm(true);
      return;
    }
    if (confirming.current) return;
    confirming.current = true;
    void Promise.resolve(
      onConfirm(quantity, { modifiers: selected, note: normalizeNote(note) })
    ).finally(() => {
      confirming.current = false;
    });
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label={product.name}>
      <div className="modal-card item-options-modal">
        <h2 className="modal-title">{product.name}</h2>

        <div className="quantity-stepper">
          <button
            type="button"
            className="quantity-step-button"
            aria-label="Umanji količinu"
            disabled={isSubmitting || quantity <= 1}
            onClick={() => setQuantity((q) => Math.max(1, q - 1))}
          >
            −
          </button>
          <div className="quantity-display">{quantity}</div>
          <button
            type="button"
            className="quantity-step-button"
            aria-label="Uvećaj količinu"
            disabled={isSubmitting || quantity >= MAX_QUANTITY}
            onClick={() => setQuantity((q) => Math.min(MAX_QUANTITY, q + 1))}
          >
            +
          </button>
        </div>

        {groups.map((group) => {
          const missing = triedConfirm && unmet.includes(group.id);
          return (
            <section
              key={group.id}
              className={`item-group${missing ? ' item-group--missing' : ''}`}
            >
              <span className="item-section-title">
                {group.name}
                {group.isRequired || group.minSelect > 0
                  ? ' · obavezno'
                  : group.maxSelect > 1
                    ? ` · do ${group.maxSelect}`
                    : ''}
              </span>
              <div className="item-chips" role="group" aria-label={group.name}>
                {group.modifiers.map((modifier) => {
                  const on = selection[group.id]?.includes(modifier.id) ?? false;
                  return (
                    <button
                      key={modifier.id}
                      type="button"
                      aria-pressed={on}
                      disabled={isSubmitting}
                      className={`item-chip${on ? ' item-chip--on' : ''}`}
                      onClick={() =>
                        setSelection((s) => toggleModifier(groups, s, group.id, modifier.id))
                      }
                    >
                      {modifier.name}
                      {modifier.priceDeltaMinor > 0 && (
                        <small> +{formatMinor(modifier.priceDeltaMinor, product.currency)}</small>
                      )}
                    </button>
                  );
                })}
              </div>
              {missing && <span className="item-group-hint">Izaberite opciju</span>}
            </section>
          );
        })}

        <ItemNoteField value={note} onChange={setNote} disabled={isSubmitting} />

        <div className="modal-actions">
          <TouchButton variant="secondary" size="lg" onClick={onCancel} disabled={isSubmitting}>
            Otkaži
          </TouchButton>
          <TouchButton variant="primary" size="lg" onClick={handleConfirm} disabled={isSubmitting}>
            {isSubmitting ? 'Dodavanje…' : `Dodaj · ${formatMinor(total, product.currency)}`}
          </TouchButton>
        </div>
      </div>
    </div>
  );
}
```

- [ ] **Step 3: `QuantityModal`** — add `const [note, setNote] = useState('');`, render `<ItemNoteField value={note} onChange={setNote} disabled={isSubmitting} />` between the keypad and `modal-actions`, change the prop to `onConfirm: (quantity: number, note?: string) => void | Promise<void>;` and call `onConfirm(quantity, normalizeNote(note))`. Export both new components from `components/index.ts`.

- [ ] **Step 4: `OrdersPage`** — import `ItemOptionsModal`; replace the confirm handler around line 74 with:

```tsx
async function handleConfirmItem(
  quantity: number,
  options?: { modifiers?: SelectedModifier[]; note?: string }
) {
  if (!pendingProduct || !user) return;
  await addProduct(pendingProduct, quantity, user.id, options);
  setPendingProduct(null);
}
```

(import `type SelectedModifier` from `@/utils/modifierSelection`; keep any existing logic of the old handler, e.g. error handling, in this function), and replace the `{pendingProduct && (<QuantityModal … />)}` block with:

```tsx
{
  pendingProduct &&
    (pendingProduct.modifierGroups?.length ? (
      <ItemOptionsModal
        product={pendingProduct}
        isSubmitting={isAddingItem}
        onConfirm={(quantity, options) => handleConfirmItem(quantity, options)}
        onCancel={() => setPendingProduct(null)}
      />
    ) : (
      <QuantityModal
        productName={pendingProduct.name}
        isSubmitting={isAddingItem}
        onConfirm={(quantity, note) => handleConfirmItem(quantity, { note })}
        onCancel={() => setPendingProduct(null)}
      />
    ));
}
```

(use whatever `isSubmitting` expression the existing `QuantityModal` usage passes.) In the cart line (`cart-item-main` block), under the name span add:

```tsx
{
  (item.modifiers.length > 0 || item.note) && (
    <span className="cart-item-extras">
      {item.modifiers.map((m) => m.name).join(', ')}
      {item.note && <em> „{item.note}“</em>}
    </span>
  );
}
```

- [ ] **Step 5: CSS** — append to `styles/index.css` (2026 standard: tokens only, ease-out, hover gated, reduced motion):

```css
/* ─── Stavka dialog: modifier chips + kitchen note ─────────────────────── */
.item-options-modal {
  max-width: 640px;
  width: min(640px, 92vw);
  max-height: 90dvh;
  overflow-y: auto;
}
.item-group,
.item-note {
  display: grid;
  gap: var(--spacing-sm);
  margin-top: var(--spacing-md);
}
.item-section-title {
  font-weight: 700;
  color: var(--color-text-secondary);
  font-size: 0.95rem;
}
.item-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-sm);
}
.item-chip {
  min-height: 48px;
  padding: 0 var(--spacing-md);
  border-radius: 999px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-tertiary);
  color: var(--color-text-primary);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  transition:
    transform var(--duration-press) var(--ease-out),
    background-color var(--duration-fast) ease,
    border-color var(--duration-fast) ease;
}
.item-chip small {
  color: var(--color-text-secondary);
  font-weight: 600;
}
.item-chip--on {
  background: var(--color-accent-fill);
  border-color: var(--color-accent-fill);
  color: #fff;
}
.item-chip--on small {
  color: rgba(255, 255, 255, 0.85);
}
.item-chip:active {
  transform: scale(0.97);
}
@media (hover: hover) and (pointer: fine) {
  .item-chip:hover:not(.item-chip--on) {
    border-color: var(--color-accent);
  }
}
.item-group--missing .item-chips {
  outline: 2px solid var(--color-warning);
  outline-offset: 4px;
  border-radius: var(--radius-md);
}
.item-group-hint {
  color: var(--color-warning);
  font-size: 0.85rem;
  font-weight: 600;
}
.item-note-input {
  min-height: 48px;
  padding: 0 var(--spacing-md);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font: inherit;
}
.cart-item-extras {
  display: block;
  font-size: 0.82rem;
  color: var(--color-text-secondary);
  margin-top: 2px;
}
.cart-item-extras em {
  font-style: normal;
  color: var(--color-warning);
}
@media (prefers-reduced-motion: reduce) {
  .item-chip {
    transition: background-color var(--duration-fast) ease;
  }
  .item-chip:active {
    transform: none;
  }
}
```

(If a token such as `--color-warning`, `--radius-md` or `--duration-press` does not exist in `index.css`, use the nearest existing one — grep `:root` first.)

- [ ] **Step 6: Verify** — `npx tsc --noEmit -p tsconfig.json` and `npx vitest run` → pass.
- [ ] **Step 7: Commit** — `git add apps/pos-web/src && git commit -m "Let cashiers pick modifiers and write kitchen notes on the POS"`.

---

### Task 7: End-to-end on the Docker stack + screenshots

**Files:** none in the repo (uses `D:\Claude\Ugostiteljski POS\materijali\src\snimanje-ekrana.cjs` and `ciscenje-test-uredjaja.cjs`).

- [ ] **Step 1: Rebuild** (in `infrastructure/docker`): `docker compose --env-file .env --profile full-stack-dev up -d --build cloud-api site-gateway pos-web` → all services healthy (`docker compose ... ps`).
- [ ] **Step 2: Drive the till** — extend the capture script with an `options` area: open a free table, tap „Kapučino", in the „Stavka" dialog choose `Ovseno` and `Srednja`, tap the `Bez leda` chip and type ` bez šećera`, confirm; screenshot the dialog (`pos-item-options`) and the cart line (`pos-order-modifiers`); send to kitchen.
- [ ] **Step 3: Verify the cloud** — `docker exec ugpos-postgres psql -U postgres -d ugostiteljski_pos -At -c "select i.product_name, i.unit_price_minor, i.line_total_minor, i.note, (select string_agg(m.name||':'||m.price_delta_minor, ',') from order_item_modifiers m where m.order_item_id=i.id) from order_items i order by i.created_at desc limit 1"` → modifiers `Ovseno:5000,Srednja:10000`, note present, `line_total_minor` equals the till's line total.
- [ ] **Step 4: Verify the KDS** — capture `kds-board` again; the Kuhinja/Piće card for that order shows the modifiers and the note. Save as `kds-modifiers`.
- [ ] **Step 5: Guest regression** — a QR guest orders a Kapučino without modifiers (script `guest-tamper.cjs` pattern, forged price) → 201, stored modifiers = `Bez mleka` (default), price = catalog.
- [ ] **Step 6: Clean up** — `node materijali/src/ciscenje-test-uredjaja.cjs`.
- [ ] **Step 7: Push** — `git push origin master` (the user asked to push feature work).
