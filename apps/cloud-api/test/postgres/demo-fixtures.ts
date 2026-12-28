import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DEMO_TABLE_POLICY, tenantScopeSql } from '../../src/modules/demo-tenant/demo-table-policy';
import type { getPostgresTestDb } from './db';

type Db = Awaited<ReturnType<typeof getPostgresTestDb>>;

/** Tenant + legal entity + location — the identity rows DemoTenantService.create writes itself. */
export async function createTenantShell(db: Db, label: string, isDemo: boolean) {
  const suffix = `${label}-${randomUUID().slice(0, 8)}`;
  const [tenant] = await db
    .insert(schema.tenants)
    .values({ name: `Tenant ${suffix}`, slug: `t-${suffix}`, isDemo })
    .returning();
  const [legalEntity] = await db
    .insert(schema.legalEntities)
    .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
    .returning();
  const [location] = await db
    .insert(schema.locations)
    .values({
      tenantId: tenant.id,
      legalEntityId: legalEntity.id,
      name: `L ${suffix}`,
      code: `L-${suffix}`,
    })
    .returning();
  return { tenantId: tenant.id, locationId: location.id };
}

/** Row count per non-global table for one tenant, through the same scope predicate reset uses. */
export async function countTenantRows(db: Db, tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [table, policy] of Object.entries(DEMO_TABLE_POLICY)) {
    if (policy.kind === 'global') continue;
    const { rows } = (await db.execute(
      sql`select count(*)::int as n from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    )) as unknown as { rows: Array<{ n: number }> };
    counts[table] = Number(rows[0].n);
  }
  return counts;
}

/**
 * Puts at least one row in every tenant-owned table the scenario writer does not
 * fill, so the isolation test can assert "every table has rows" as a precondition
 * rather than trusting that it does. Call AFTER writeDemoScenario (it reuses the
 * scenario's employee, product, warehouse and inventory product).
 *
 * If an insert fails with a NOT NULL violation after a future migration, add the
 * column named in the error — the precondition assertion is what caught it.
 */
export async function fillEveryTenantTable(
  db: Db,
  tenantId: string,
  locationId: string
): Promise<void> {
  const [employee] = await db
    .select()
    .from(schema.employees)
    .where(eq(schema.employees.tenantId, tenantId))
    .limit(1);
  const [product] = await db
    .select()
    .from(schema.products)
    .where(eq(schema.products.tenantId, tenantId))
    .limit(1);
  const [warehouse] = await db
    .select()
    .from(schema.warehouses)
    .where(eq(schema.warehouses.tenantId, tenantId))
    .limit(1);
  const [invProduct] = await db
    .select()
    .from(schema.inventoryProducts)
    .where(eq(schema.inventoryProducts.tenantId, tenantId))
    .limit(1);
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.tenantId, tenantId))
    .limit(1);
  const now = new Date();
  const u = () => randomUUID();
  const [orderItem] = await db
    .select()
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, order.id))
    .limit(1);
  await db.insert(schema.orderPriceDifferences).values({
    tenantId,
    orderId: order.id,
    orderItemId: orderItem.id,
    productName: orderItem.productName,
    quantity: orderItem.quantity,
    tillUnitPriceMinor: 1,
    catalogUnitPriceMinor: 2,
    differenceMinor: orderItem.quantity,
  });

  await db
    .insert(schema.auditLogs)
    .values({ tenantId, actorType: 'system', action: 'test.fixture' });
  await db
    .insert(schema.idempotencyKeys)
    .values({ tenantId, idempotencyKey: u(), commandType: 'test', requestHash: 'h' });
  await db.insert(schema.syncInboxEvents).values({
    tenantId,
    eventId: u(),
    aggregateType: 'order',
    aggregateId: u(),
    eventType: 'test',
    payload: {},
  });
  await db.insert(schema.fiscalDocuments).values({
    tenantId,
    locationId,
    gatewayDocumentId: u(),
    invoiceType: 'Normal',
    transactionType: 'Sale',
    status: 'succeeded',
    totalAmountMinor: 1000,
    invoiceNumber: `FX-${u().slice(0, 8)}`,
    issuedAt: now,
  });
  await db
    .insert(schema.fiscalLocationSettings)
    .values({ tenantId, locationId, stornoApprovalThresholdMinor: 5000, version: 1 });
  await db.insert(schema.discounts).values({ tenantId, name: 'Popust', orderId: order.id });
  await db.insert(schema.shiftRosterEntries).values({
    tenantId,
    locationId,
    employeeId: employee.id,
    scheduledStart: now,
    scheduledEnd: now,
  });
  await db.insert(schema.shifts).values({ tenantId, locationId, employeeId: employee.id });
  const [supplier] = await db
    .insert(schema.suppliers)
    .values({ tenantId, name: 'Dobavljač', code: `S-${u().slice(0, 6)}` })
    .returning();
  const [po] = await db
    .insert(schema.purchaseOrders)
    .values({ tenantId, orderNumber: 1, supplierId: supplier.id, warehouseId: warehouse.id })
    .returning();
  await db
    .insert(schema.purchaseOrderLines)
    .values({ purchaseOrderId: po.id, inventoryProductId: invProduct.id, quantity: '1' });
  const [receipt] = await db
    .insert(schema.stockReceipts)
    .values({ tenantId, warehouseId: warehouse.id, receiptNumber: 1 })
    .returning();
  await db
    .insert(schema.stockReceiptLines)
    .values({ stockReceiptId: receipt.id, inventoryProductId: invProduct.id, quantity: '1' });
  const [count] = await db
    .insert(schema.stockCounts)
    .values({ tenantId, warehouseId: warehouse.id })
    .returning();
  await db
    .insert(schema.stockCountLines)
    .values({ stockCountId: count.id, inventoryProductId: invProduct.id });
  await db.insert(schema.productIngredients).values({
    tenantId,
    productId: product.id,
    inventoryProductId: invProduct.id,
    quantityPerUnit: '0.1',
  });
  await db.insert(schema.onboardingSteps).values({ tenantId, stepKey: 'location', status: 'done' });
  const [gatewayDevice] = await db
    .insert(schema.devices)
    .values({
      tenantId,
      locationId,
      deviceType: 'site_gateway',
      name: 'Demo gateway',
      credentialHash: u(),
    })
    .returning();
  // A device waiting for approval: pairing identity, preserved like the pairing code below.
  await db.insert(schema.terminalPairingRequests).values({
    tenantId,
    locationId,
    gatewayDeviceId: gatewayDevice.id,
    localRequestId: u(),
    deviceType: 'pos',
    suggestedName: 'Kasa 2',
    verificationCode: '482173',
    expiresAt: now,
  });
  await db.insert(schema.devicePairingCodes).values({
    tenantId,
    locationId,
    deviceType: 'pos',
    codeHash: u(),
    expiresAt: now,
  });
  await db.insert(schema.tenantLicenceState).values({ tenantId, subscriptionId: u() });
  await db.insert(schema.tenantModuleSettings).values({
    tenantId,
    moduleKey: 'kds',
    enabled: true,
    setByActorType: 'tenant_admin',
    setBy: 'test',
  });
  await db
    .insert(schema.locationModuleSettings)
    .values({ tenantId, locationId, moduleKey: 'kds', setBy: 'test' });
  await db
    .insert(schema.deliveryPlatformConfigs)
    .values({ tenantId, locationId, platform: 'wolt' });
  const [rule] = await db
    .insert(schema.notificationRules)
    .values({
      tenantId,
      ruleKey: `r-${u().slice(0, 8)}`,
      name: 'Pravilo',
      category: 'stock',
      eventType: 'stock.low',
    })
    .returning();
  const [event] = await db
    .insert(schema.notificationEvents)
    .values({ tenantId, ruleId: rule.id, eventType: 'stock.low', dedupKey: u(), title: 'Zalihe' })
    .returning();
  await db.insert(schema.notificationDeliveries).values({
    tenantId,
    notificationEventId: event.id,
    channel: 'in_app',
    status: 'delivered',
    // Every real code path that sets 'delivered' also sets deliveredAt; without it this row
    // broke notification-invariants' table-wide scan on a server shared across spec files.
    deliveredAt: new Date(),
  });
  await db
    .insert(schema.notificationPreferences)
    .values({ tenantId, employeeId: employee.id, channel: 'in_app' });
  await db
    .insert(schema.pushTokens)
    .values({ tenantId, employeeId: employee.id, token: u(), platform: 'web' });
  await db.insert(schema.mcpApiKeys).values({
    tenantId,
    employeeId: employee.id,
    name: 'demo',
    keyPrefix: u().slice(0, 8),
    keyHash: u(),
    scope: 'read',
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  await db
    .insert(schema.notificationWebhookEndpoints)
    .values({ tenantId, url: 'https://example.test/hook', secret: 's' });
}
