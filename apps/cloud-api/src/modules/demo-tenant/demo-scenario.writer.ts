import { randomUUID } from 'node:crypto';
import { and, eq, getTableColumns, inArray } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../../database/schema';
import { DEMO_EMPLOYEE_PASSWORD, hashPassword, hashPin } from '../../database/seed-credentials';
import { pinLookup, requirePinLookupKey } from '../../common/auth/pin-lookup';
import { PaymentService } from '../payments/payment.service';
import type { DemoScenario } from './scenario/demo-scenario.types';

export type DemoTx = NodePgDatabase<typeof schema>;
export interface DemoSecrets {
  pinHashes: Record<string, string>;
  /**
   * The searchable digest of an employee's PIN, per restaurant. It depends on the tenant id, which
   * a brand-new demo tenant only gets inside the transaction, so it is a function and not a value.
   */
  pinLookupFor: (employeeKey: string, tenantId: string) => string;
  passwordHash: string;
}
export interface DemoWriteResult {
  counts: Record<string, number>;
}

/** Hashing is slow (argon2) — done once, before the transaction opens, so the row lock is held briefly. */
export async function hashDemoSecrets(
  scenario: DemoScenario,
  pinKey: string = requirePinLookupKey()
): Promise<DemoSecrets> {
  const pinHashes: Record<string, string> = {};
  const pins: Record<string, string> = {};
  for (const e of scenario.employees) {
    pinHashes[e.key] = hashPin(e.pin);
    pins[e.key] = e.pin;
  }
  return {
    pinHashes,
    pinLookupFor: (employeeKey, tenantId) => pinLookup(pinKey, tenantId, pins[employeeKey]),
    passwordHash: await hashPassword(DEMO_EMPLOYEE_PASSWORD),
  };
}

/**
 * State shared by the writer's blocks. The catalog block mints ids that the orders and inventory
 * blocks look up by key, so it cannot own its own `key()`: it must write into the same map.
 */
export interface DemoWriteContext {
  tx: DemoTx;
  tenantId: string;
  locationId: string;
  ts: Date;
  key: (ns: string, k: string) => string;
  /** Points a key at a row that already exists, so later blocks reference it instead of a new one. */
  rebind: (ns: string, k: string, existingId: string) => void;
  insert: (table: PgTable, name: string, rows: Array<Record<string, unknown>>) => Promise<void>;
  counts: Record<string, number>;
}

export function createDemoWriteContext(
  tx: DemoTx,
  input: { tenantId: string; locationId: string; ts: Date }
): DemoWriteContext {
  const id = new Map<string, string>();
  const key = (ns: string, k: string) => {
    const full = `${ns}:${k}`;
    if (!id.has(full)) id.set(full, randomUUID());
    return id.get(full)!;
  };
  const rebind = (ns: string, k: string, existingId: string) => {
    id.set(`${ns}:${k}`, existingId);
  };
  const counts: Record<string, number> = {};
  const insert = async (table: PgTable, name: string, rows: Array<Record<string, unknown>>) => {
    assertKnownColumns(table, name, rows);
    counts[name] = (counts[name] ?? 0) + rows.length;
    // Chunked: 60+ orders with items and modifiers can exceed the bind-parameter limit in one statement.
    for (let i = 0; i < rows.length; i += 500)
      await tx.insert(table).values(rows.slice(i, i + 500));
  };
  return { tx, ...input, key, rebind, insert, counts };
}

// Drizzle silently drops a property that is not a column, so a renamed
// column would turn into a quietly missing value. Refuse it instead.
function assertKnownColumns(table: PgTable, name: string, rows: Array<Record<string, unknown>>) {
  const columns = getTableColumns(table);
  for (const row of rows) {
    const unknown = Object.keys(row).filter((k) => !(k in columns));
    if (unknown.length)
      throw new Error(`Demo writer: ${name} has no column(s) ${unknown.join(', ')}`);
  }
}

export type DemoCatalogInput = Pick<
  DemoScenario,
  'taxProfiles' | 'categories' | 'modifierGroups' | 'products' | 'paymentMethods'
>;

/**
 * Writes the sellable catalog: tax profiles, categories, modifiers, products, the standard price
 * list and payment methods. Used by the sales demo (fresh tenant, plain inserts) and by the
 * first-run wizard's sample menu (`reuseExisting`).
 *
 * `reuseExisting` is for a tenant that may already own some of the unique-coded rows (tax
 * profiles, categories, modifier groups, the price list, payment methods): those inserts are
 * ON CONFLICT DO NOTHING and the key then points at the row that is there, looked up by code on
 * this tenant only. Everything keyed by code is the owner's after that, never overwritten.
 */
export async function writeDemoCatalog(
  ctx: DemoWriteContext,
  s: DemoCatalogInput,
  opts: { reuseExisting?: boolean } = {}
): Promise<{ products: number }> {
  const { tx, tenantId, locationId, ts, key, insert } = ctx;
  const reuse = opts.reuseExisting === true;

  /** Returns the ids (as minted here) of the rows this call actually inserted. */
  const insertCoded = async (
    table: PgTable,
    name: string,
    entries: Array<{
      ns: string;
      k: string;
      row: Record<string, unknown> & { id: string; code: string };
    }>
  ): Promise<Set<string>> => {
    const rows = entries.map((e) => e.row);
    if (!reuse) {
      await insert(table, name, rows);
      return new Set(rows.map((r) => r.id));
    }
    if (rows.length === 0) return new Set();
    assertKnownColumns(table, name, rows);
    const t = table as any;
    const inserted = new Set<string>();
    for (let i = 0; i < rows.length; i += 500) {
      const got: Array<{ id: string }> = await tx
        .insert(table)
        .values(rows.slice(i, i + 500) as any)
        .onConflictDoNothing()
        .returning({ id: t.id });
      for (const g of got) inserted.add(g.id);
    }
    ctx.counts[name] = (ctx.counts[name] ?? 0) + inserted.size;
    const existing: Array<{ id: string; code: string }> = await tx
      .select({ id: t.id, code: t.code })
      .from(table)
      .where(
        and(
          eq(t.tenantId, tenantId),
          inArray(
            t.code,
            rows.map((r) => r.code)
          )
        )
      );
    const byCode = new Map(existing.map((r) => [r.code, r.id]));
    for (const e of entries) {
      const found = byCode.get(e.row.code);
      // A conflict on some other unique index would leave no row of ours to point at; failing
      // here rolls the whole load back instead of writing products that reference nothing.
      if (!found) throw new Error(`Demo catalog: ${name} "${e.row.code}" was not written`);
      if (found !== e.row.id) ctx.rebind(e.ns, e.k, found);
    }
    return inserted;
  };

  // A tenant that already has a default tax profile keeps it as the default.
  let keepDefaultTax = false;
  if (reuse) {
    const [hasDefault] = await tx
      .select({ id: schema.taxProfiles.id })
      .from(schema.taxProfiles)
      .where(and(eq(schema.taxProfiles.tenantId, tenantId), eq(schema.taxProfiles.isDefault, true)))
      .limit(1);
    keepDefaultTax = !!hasDefault;
  }

  await insertCoded(
    schema.taxProfiles,
    'tax_profiles',
    s.taxProfiles.map((t) => ({
      ns: 'tax',
      k: t.key,
      row: {
        id: key('tax', t.key),
        tenantId,
        code: t.code,
        name: t.name,
        rateBps: t.rateBps,
        rateType: t.rateType,
        isDefault: keepDefaultTax ? false : t.isDefault,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      },
    }))
  );
  await insertCoded(
    schema.categories,
    'categories',
    s.categories.map((c) => ({
      ns: 'cat',
      k: c.key,
      row: {
        id: key('cat', c.key),
        tenantId,
        code: c.code,
        name: c.name,
        displayOrder: c.displayOrder,
        color: c.color,
        icon: c.icon,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      },
    }))
  );
  const groupInserted = await insertCoded(
    schema.modifierGroups,
    'modifier_groups',
    s.modifierGroups.map((g) => ({
      ns: 'mg',
      k: g.key,
      row: {
        id: key('mg', g.key),
        tenantId,
        code: g.code,
        name: g.name,
        minSelect: g.minSelect,
        maxSelect: g.maxSelect,
        isRequired: g.isRequired,
        displayOrder: g.displayOrder,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      },
    }))
  );
  await insert(
    schema.modifiers,
    'modifiers',
    s.modifierGroups
      // Modifiers go only under a group this call made; a group the owner already had keeps its own.
      .filter((g) => !reuse || groupInserted.has(key('mg', g.key)))
      .flatMap((g) =>
        g.modifiers.map((m) => ({
          id: key('mod', m.key),
          groupId: key('mg', g.key),
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
          isDefault: m.isDefault,
          displayOrder: m.displayOrder,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        }))
      )
  );
  await insert(
    schema.products,
    'products',
    s.products.map((p) => ({
      id: key('prod', p.key),
      tenantId,
      categoryId: key('cat', p.categoryKey),
      taxProfileId: key('tax', p.taxKey),
      sku: p.sku,
      name: p.name,
      status: 'active',
      basePriceMinor: p.basePriceMinor,
      currency: 'RSD',
      isSoldByWeight: false,
      kitchenStation: p.kitchenStation,
      preparationMinutes: p.preparationMinutes,
      allergens: p.allergens,
      tags: p.tags,
      displayOrder: p.displayOrder,
      imageUrl: p.imageUrl,
      metadata: {},
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.productVariants,
    'product_variants',
    s.products.flatMap((p) =>
      p.variants.map((v) => ({
        id: key('var', v.key),
        productId: key('prod', p.key),
        name: v.name,
        sku: v.sku,
        priceDeltaMinor: v.priceDeltaMinor,
        isDefault: v.isDefault,
        displayOrder: v.displayOrder,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      }))
    )
  );
  await insert(
    schema.productModifierGroups,
    'product_modifier_groups',
    s.products.flatMap((p) =>
      p.modifierGroupKeys.map((g, i) => ({
        productId: key('prod', p.key),
        groupId: key('mg', g),
        displayOrder: i + 1,
      }))
    )
  );
  if (s.products.length > 0) {
    await insertCoded(schema.priceLists, 'price_lists', [
      {
        ns: 'pl',
        k: 'STANDARD',
        row: {
          id: key('pl', 'STANDARD'),
          tenantId,
          locationId,
          code: 'STANDARD',
          name: 'Standardna cena',
          scope: 'location',
          currency: 'RSD',
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        },
      },
    ]);
    const priceListId = key('pl', 'STANDARD');
    await insert(
      schema.priceListItems,
      'price_list_items',
      s.products.map((p) => ({
        id: randomUUID(),
        priceListId,
        productId: key('prod', p.key),
        priceMinor: p.basePriceMinor,
        createdAt: ts,
        updatedAt: ts,
      }))
    );
  }
  await insertCoded(
    schema.paymentMethods,
    'payment_methods',
    s.paymentMethods.map((m) => ({
      ns: 'pm',
      k: m.key,
      row: {
        id: key('pm', m.key),
        tenantId,
        code: m.key,
        name: m.name,
        type: m.type,
        isActive: true,
        requiresReference: m.requiresReference,
        displayOrder: m.displayOrder,
        settings: {},
        createdAt: ts,
        updatedAt: ts,
      },
    }))
  );
  return { products: s.products.length };
}

/**
 * Inserts one scenario for one tenant using the caller's transaction. It never
 * reads or writes a row of any other tenant: every insert carries `tenantId`
 * (or a parent id minted here), and the only UPDATE is on this tenant's tables.
 * UUIDs are minted here, not in the builder, because the same scenario is
 * written for many tenants and primary keys are global.
 */
export async function writeDemoScenario(
  tx: DemoTx,
  input: { tenantId: string; locationId: string; scenario: DemoScenario; secrets: DemoSecrets }
): Promise<DemoWriteResult> {
  const { tenantId, locationId, scenario: s, secrets } = input;
  const ctx = createDemoWriteContext(tx, { tenantId, locationId, ts: s.generatedAt });
  const { ts, key, insert, counts } = ctx;

  // --- catalog ---
  await writeDemoCatalog(ctx, s);

  // --- people ---
  await insert(
    schema.roles,
    'roles',
    s.roles.map((r) => ({
      id: key('role', r.key),
      tenantId,
      name: r.name,
      description: r.description,
      isSystem: r.isSystem,
      permissions: Object.fromEntries(r.permissions.map((p) => [p, true])),
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.rolePermissions,
    'role_permissions',
    s.roles.flatMap((r) =>
      r.permissions.map((permissionKey) => ({
        roleId: key('role', r.key),
        permissionKey,
        grantedAt: ts,
      }))
    )
  );
  await insert(
    schema.employees,
    'employees',
    s.employees.map((e) => ({
      id: key('emp', e.key),
      tenantId,
      locationId,
      email: e.email,
      firstName: e.firstName,
      lastName: e.lastName,
      employeeCode: e.code,
      pinHash: secrets.pinHashes[e.key],
      pinLookup: secrets.pinLookupFor(e.key, tenantId),
      passwordHash: e.hasPassword ? secrets.passwordHash : null,
      isActive: true,
      hiredAt: ts,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.employeeRoles,
    'employee_roles',
    s.employees.map((e) => ({
      employeeId: key('emp', e.key),
      roleId: key('role', e.roleKey),
      assignedAt: ts,
    }))
  );

  // --- venue ---
  await insert(
    schema.kitchenStations,
    'kitchen_stations',
    s.stations.map((st) => ({
      id: key('st', st.key),
      tenantId,
      locationId,
      code: st.code,
      name: st.name,
      displayOrder: st.displayOrder,
      settings: st.settings,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.areas,
    'areas',
    s.areas.map((a) => ({
      id: key('area', a.key),
      locationId,
      name: a.name,
      code: a.code,
      type: a.type,
      displayOrder: a.displayOrder,
      settings: {},
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  const openTableKeys = new Set(
    s.orders.filter((o) => o.status !== 'closed').map((o) => o.tableKey)
  );
  const tableArea = new Map<string, { areaKey: string; name: string }>();
  await insert(
    schema.tables,
    'tables',
    s.areas.flatMap((a) =>
      a.tables.map((t) => {
        tableArea.set(t.key, { areaKey: a.key, name: `${a.name} — sto ${t.number}` });
        return {
          id: key('table', t.key),
          areaId: key('area', a.key),
          number: t.number,
          name: `${a.name} — sto ${t.number}`,
          capacity: t.capacity,
          status: openTableKeys.has(t.key) ? 'occupied' : 'available',
          position: t.position,
          settings: {},
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        };
      })
    )
  );

  // --- orders ---
  const businessDate = s.businessDate;
  // The split bill goes in unpaid, like any open order; its payments are captured further down.
  const allOrders = [...s.orders, s.splitBill.order];
  await insert(
    schema.orders,
    'orders',
    allOrders.map((o) => ({
      id: key('order', o.key),
      tenantId,
      locationId,
      tableId: o.tableKey ? key('table', o.tableKey) : null,
      areaId: o.tableKey ? key('area', tableArea.get(o.tableKey)!.areaKey) : null,
      employeeId: key('emp', o.employeeKey),
      orderNumber: o.orderNumber,
      type: 'dine_in',
      status: o.status,
      guestCount: o.guestCount,
      currency: 'RSD',
      subtotalMinor: o.totals.subtotalMinor,
      taxMinor: o.totals.taxMinor,
      discountMinor: o.totals.discountMinor,
      tipMinor: 0,
      totalMinor: o.totals.totalMinor,
      paidMinor: o.payments.reduce((sum, p) => sum + p.amountMinor, 0),
      openedAt: o.openedAt,
      closedAt: o.closedAt,
      businessDate,
      revision: o.status === 'closed' ? 3 : 2,
      metadata: { demo: true },
      createdAt: o.openedAt,
      updatedAt: o.closedAt ?? o.openedAt,
    }))
  );
  await insert(
    schema.orderItems,
    'order_items',
    allOrders.flatMap((o) =>
      o.items.map((it, idx) => ({
        id: key('item', it.key),
        orderId: key('order', o.key),
        productId: key('prod', it.productKey),
        productName: it.productName,
        quantity: it.quantity,
        unitPriceMinor: it.unitPriceMinor,
        taxRateBps: it.taxRateBps,
        taxMinor: it.totals.taxMinor,
        discountMinor: it.totals.discountMinor,
        lineTotalMinor: it.totals.totalMinor,
        status: it.status,
        kitchenStation: it.kitchenStation,
        course: 1,
        displayOrder: idx + 1,
        note: it.note,
        sentAt: o.openedAt,
        servedAt: it.status === 'served' ? o.closedAt : null,
        createdAt: o.openedAt,
        updatedAt: o.openedAt,
      }))
    )
  );
  await insert(
    schema.orderItemModifiers,
    'order_item_modifiers',
    allOrders.flatMap((o) =>
      o.items.flatMap((it) =>
        it.modifiers.map((m) => ({
          id: randomUUID(),
          orderItemId: key('item', it.key),
          modifierId: key('mod', m.modifierKey),
          groupId: key('mg', m.groupKey),
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
          quantity: 1,
          createdAt: o.openedAt,
        }))
      )
    )
  );
  await insert(
    schema.orderStatusHistory,
    'order_status_history',
    allOrders.flatMap((o) => {
      const rows = [
        {
          id: randomUUID(),
          orderId: key('order', o.key),
          fromStatus: null as string | null,
          toStatus: 'open',
          employeeId: key('emp', o.employeeKey),
          createdAt: o.openedAt,
        },
        {
          id: randomUUID(),
          orderId: key('order', o.key),
          fromStatus: 'open',
          toStatus: 'sent',
          employeeId: key('emp', o.employeeKey),
          createdAt: o.openedAt,
        },
      ];
      if (o.closedAt)
        rows.push({
          id: randomUUID(),
          orderId: key('order', o.key),
          fromStatus: 'sent',
          toStatus: 'closed',
          employeeId: key('emp', 'cashier'),
          createdAt: o.closedAt,
        });
      return rows;
    })
  );

  // --- cash & payments ---
  await insert(
    schema.cashSessions,
    'cash_sessions',
    s.cashSessions.map((c) => ({
      id: key('cs', c.key),
      tenantId,
      locationId,
      employeeId: key('emp', c.employeeKey),
      status: c.status,
      openingFloatMinor: c.openingFloatMinor,
      closingCountMinor: c.closingCountMinor,
      expectedCashMinor: c.expectedCashMinor,
      varianceMinor: c.varianceMinor,
      currency: 'RSD',
      openedAt: c.openedAt,
      closedAt: c.closedAt,
      note: c.note,
      createdAt: c.openedAt,
      updatedAt: c.closedAt ?? c.openedAt,
    }))
  );
  const payments = s.orders.flatMap((o) =>
    o.payments.map((p, i) => ({ o, p, paymentId: key('pay', `${o.key}-${i}`) }))
  );
  await insert(
    schema.payments,
    'payments',
    payments.map(({ o, p, paymentId }) => ({
      id: paymentId,
      tenantId,
      locationId,
      orderId: key('order', o.key),
      paymentMethodId: key('pm', p.method),
      methodType: p.method === 'CASH' ? 'cash' : 'card',
      status: 'captured',
      amountMinor: p.amountMinor,
      tipMinor: 0,
      currency: 'RSD',
      reference: p.reference,
      employeeId: key('emp', 'cashier'),
      cashSessionId: p.cashSessionKey ? key('cs', p.cashSessionKey) : null,
      capturedAt: p.capturedAt,
      metadata: { demo: true },
      createdAt: p.capturedAt,
      updatedAt: p.capturedAt,
    }))
  );
  await insert(
    schema.paymentAllocations,
    'payment_allocations',
    payments.map(({ o, p, paymentId }) => ({
      id: randomUUID(),
      tenantId,
      paymentId,
      orderId: key('order', o.key),
      amountMinor: p.amountMinor,
      createdAt: p.capturedAt,
    }))
  );
  await insert(schema.cashMovements, 'cash_movements', [
    ...s.cashSessions.map((c) => ({
      id: randomUUID(),
      cashSessionId: key('cs', c.key),
      type: 'open_float',
      amountMinor: c.openingFloatMinor,
      employeeId: key('emp', c.employeeKey),
      createdAt: c.openedAt,
    })),
    ...payments
      .filter(({ p }) => p.cashSessionKey)
      .map(({ p, paymentId }) => ({
        id: randomUUID(),
        cashSessionId: key('cs', p.cashSessionKey!),
        type: 'sale',
        amountMinor: p.amountMinor,
        paymentId,
        employeeId: key('emp', 'cashier'),
        createdAt: p.capturedAt,
      })),
  ]);

  // --- split bill: paid per line through the till's own service, never by a direct insert ---
  // PaymentService runs on this transaction (its own transaction becomes a savepoint), so a
  // refused allocation rolls the whole demo load back instead of leaving a half-paid bill.
  // No notifications/inventory are passed: the demo has no external effects.
  const till = new PaymentService(tx);
  const splitOrderId = key('order', s.splitBill.order.key);
  for (const share of s.splitBill.shares) {
    await till.capturePayment({
      tenantId,
      locationId,
      orderId: splitOrderId,
      paymentMethodId: key('pm', share.method),
      methodType: share.method === 'CASH' ? 'cash' : 'card',
      amountMinor: share.allocations.reduce((sum, a) => sum + a.amountMinor, 0),
      reference: share.reference ?? undefined,
      employeeId: key('emp', 'cashier'),
      cashSessionId: share.method === 'CASH' ? key('cs', 'cs-evening') : undefined,
      allocations: share.allocations.map((a) => ({
        orderItemId: key('item', a.itemKey),
        amountMinor: a.amountMinor,
      })),
    });
  }
  // The service wrote these rows, not `insert`, so the reported counts are topped up by hand.
  const bump = (name: string, n: number) => (counts[name] = (counts[name] ?? 0) + n);
  bump('payments', s.splitBill.shares.length);
  bump(
    'payment_allocations',
    s.splitBill.shares.reduce((n, sh) => n + sh.allocations.length, 0)
  );
  bump('cash_movements', s.splitBill.shares.filter((sh) => sh.method === 'CASH').length);

  // --- KDS ---
  await insert(
    schema.productionTickets,
    'production_tickets',
    s.productionTickets.map((t) => {
      const o = s.orders.find((x) => x.key === t.orderKey)!;
      return {
        id: key('ticket', t.key),
        tenantId,
        locationId,
        stationId: key('st', t.stationKey),
        sourceOrderId: key('order', o.key),
        sourceOrderNumber: o.orderNumber,
        sourceRoundId: randomUUID(),
        orderTypeSnapshot: 'dine_in',
        tableId: o.tableKey ? key('table', o.tableKey) : null,
        tableDisplayNameSnapshot: o.tableKey ? tableArea.get(o.tableKey)!.name : null,
        operatorId: key('emp', o.employeeKey),
        priority: 'normal',
        status: t.status,
        sentAt: t.sentAt,
        firstStartedAt: t.firstStartedAt,
        readyAt: t.readyAt,
        createdAt: t.sentAt,
        updatedAt: t.readyAt ?? t.firstStartedAt ?? t.sentAt,
      };
    })
  );
  await insert(
    schema.productionTicketItems,
    'production_ticket_items',
    s.productionTickets.flatMap((t) => {
      const o = s.orders.find((x) => x.key === t.orderKey)!;
      return t.itemKeys.map((ik, idx) => {
        const it = o.items.find((x) => x.key === ik)!;
        return {
          id: randomUUID(),
          productionTicketId: key('ticket', t.key),
          sourceOrderItemId: key('item', it.key),
          catalogItemId: key('prod', it.productKey),
          nameSnapshot: it.productName,
          quantitySnapshot: it.quantity,
          modifierSnapshot: it.modifiers.map((m) => ({
            name: m.name,
            priceDeltaMinor: m.priceDeltaMinor,
            quantity: 1,
          })),
          noteSnapshot: it.note,
          courseSnapshot: 1,
          displayOrderSnapshot: idx + 1,
          status: t.status,
          queuedAt: t.sentAt,
          startedAt: t.firstStartedAt,
          readyAt: t.readyAt,
          createdAt: t.sentAt,
          updatedAt: t.sentAt,
        };
      });
    })
  );

  // --- guest requests ---
  await insert(
    schema.guestRequests,
    'guest_requests',
    s.guestRequests.map((g) => ({
      id: randomUUID(),
      tenantId,
      locationId,
      tableId: key('table', g.tableKey),
      type: g.type,
      status: 'open',
      createdAt: g.createdAt,
    }))
  );

  // --- inventory ---
  const warehouseId = randomUUID();
  await insert(
    schema.unitsOfMeasure,
    'units_of_measure',
    s.inventory.units.map((u) => ({
      id: key('uom', u.code),
      tenantId,
      code: u.code,
      name: u.name,
      abbreviation: u.abbreviation,
      type: u.type,
      isBaseUnit: true,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(schema.warehouses, 'warehouses', [
    {
      id: warehouseId,
      tenantId,
      locationId,
      name: s.inventory.warehouse.name,
      code: s.inventory.warehouse.code,
      type: 'storage',
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    },
  ]);
  await insert(
    schema.inventoryProducts,
    'inventory_products',
    s.inventory.items.map((i) => ({
      id: key('inv', i.key),
      tenantId,
      unitOfMeasureId: key('uom', i.unitCode),
      name: i.name,
      sku: i.sku,
      category: i.category,
      purchasePriceMinor: i.costMinor,
      defaultCostMinor: i.costMinor,
      reorderLevel: String(i.reorderLevel),
      reorderQuantity: String(i.reorderLevel * 2),
      isTracked: true,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.inventoryLevels,
    'inventory_levels',
    s.inventory.items.map((i) => ({
      id: randomUUID(),
      tenantId,
      warehouseId,
      inventoryProductId: key('inv', i.key),
      quantityOnHand: String(i.onHand),
      averageCostMinor: i.costMinor,
      lastMovementAt: ts,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  // One opening-balance movement per item so the level equals the movement ledger.
  await insert(
    schema.inventoryMovements,
    'inventory_movements',
    s.inventory.items.map((i) => ({
      id: randomUUID(),
      tenantId,
      inventoryProductId: key('inv', i.key),
      warehouseId,
      type: 'opening_balance',
      quantity: String(i.onHand),
      unitCostMinor: i.costMinor,
      note: 'Demo početno stanje',
      occurredAt: ts,
      createdAt: ts,
    }))
  );

  // One COGS snapshot (migration 0058) so the demo's margin screens have a costed row to show:
  // the first item of the first closed order, one unit of the first stock item at its cost.
  // A fixed illustration, not derived from a recipe.
  const cogsOrder = s.orders.find((o) => o.status === 'closed' && o.items.length > 0);
  const cogsStock = s.inventory.items[0];
  if (cogsOrder && cogsStock) {
    const it = cogsOrder.items[0]!;
    const cogsId = key('cogs', it.key);
    await insert(schema.orderItemCogs, 'order_item_cogs', [
      {
        id: cogsId,
        tenantId,
        locationId,
        orderId: key('order', cogsOrder.key),
        orderItemId: key('item', it.key),
        kind: 'sale',
        productId: key('prod', it.productKey),
        productName: it.productName,
        quantitySold: it.quantity,
        businessDate,
        employeeId: key('emp', cogsOrder.employeeKey),
        costStatus: 'costed',
        cogsMinor: BigInt(cogsStock.costMinor) * BigInt(it.quantity),
        occurredAt: cogsOrder.closedAt ?? ts,
        createdAt: ts,
      },
    ]);
    await insert(schema.orderItemCogsLines, 'order_item_cogs_lines', [
      {
        id: key('cogsline', it.key),
        tenantId,
        cogsId,
        inventoryProductId: key('inv', cogsStock.key),
        inventoryProductName: cogsStock.name,
        warehouseId,
        quantityConsumed: String(it.quantity),
        quantityPerUnit: '1',
        unitCostMicro: BigInt(cogsStock.costMinor) * 1_000_000n,
        costBasis: 'average',
        costMicro: BigInt(cogsStock.costMinor) * BigInt(it.quantity) * 1_000_000n,
      },
    ]);
  }

  return { counts };
}
