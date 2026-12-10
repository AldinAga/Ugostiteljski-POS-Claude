import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, asc } from 'drizzle-orm';

@Injectable()
export class PermissionService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: { key: string; module: string; description?: string }) {
    const [perm] = await this.db
      .insert(schema.permissions)
      .values({
        id: crypto.randomUUID(),
        key: data.key,
        module: data.module,
        description: data.description,
        createdAt: new Date(),
      })
      .returning();
    return perm;
  }

  async listAll() {
    return this.db
      .select()
      .from(schema.permissions)
      .orderBy(asc(schema.permissions.module), asc(schema.permissions.key));
  }

  async findByModule(module: string) {
    return this.db
      .select()
      .from(schema.permissions)
      .where(eq(schema.permissions.module, module))
      .orderBy(asc(schema.permissions.key));
  }

  async findByKey(key: string) {
    const [perm] = await this.db
      .select()
      .from(schema.permissions)
      .where(eq(schema.permissions.key, key))
      .limit(1);
    return perm;
  }

  async seedDefaultPermissions() {
    const defaults = [
      // POS core
      { key: 'pos.orders.create', module: 'pos', description: 'Create orders' },
      { key: 'pos.orders.read', module: 'pos', description: 'View orders' },
      { key: 'pos.orders.update', module: 'pos', description: 'Update orders' },
      { key: 'pos.orders.void', module: 'pos', description: 'Void orders' },
      { key: 'pos.payments.create', module: 'pos', description: 'Process payments' },
      { key: 'pos.payments.refund', module: 'pos', description: 'Refund payments' },
      { key: 'pos.fiscal.copy', module: 'pos', description: 'Issue a copy of a fiscal receipt' },
      { key: 'pos.fiscal.advance', module: 'pos', description: 'Issue an advance fiscal receipt' },
      {
        key: 'pos.payments.refund.approve',
        module: 'pos',
        description: 'Approve a fiscal storno with a supervisor PIN',
      },
      { key: 'pos.tables.manage', module: 'pos', description: 'Manage table status' },
      { key: 'pos.cash.drawer', module: 'pos', description: 'Open cash drawer' },
      // Inventory
      { key: 'inventory.stock.read', module: 'inventory', description: 'View stock levels' },
      { key: 'inventory.stock.adjust', module: 'inventory', description: 'Adjust stock' },
      { key: 'inventory.transfers.create', module: 'inventory', description: 'Create transfers' },
      // Procurement
      {
        key: 'procurement.orders.create',
        module: 'procurement',
        description: 'Create purchase orders',
      },
      {
        key: 'procurement.orders.approve',
        module: 'procurement',
        description: 'Approve purchase orders',
      },
      { key: 'procurement.receiving', module: 'procurement', description: 'Receive goods' },
      // KDS
      { key: 'kds.orders.view', module: 'kds', description: 'View KDS orders' },
      { key: 'kds.orders.bump', module: 'kds', description: 'Bump/complete KDS orders' },
      { key: 'kds.stations.manage', module: 'kds', description: 'Manage kitchen stations' },
      // Analytics
      { key: 'analytics.reports.view', module: 'analytics', description: 'View reports' },
      { key: 'analytics.reports.export', module: 'analytics', description: 'Export reports' },
      // Fiscalization
      {
        key: 'fiscalization.invoices.create',
        module: 'fiscalization',
        description: 'Create fiscal invoices',
      },
      { key: 'fiscalization.zreports', module: 'fiscalization', description: 'Z-reports' },
      // Tenancy/Users
      { key: 'tenancy.users.manage', module: 'tenancy', description: 'Manage employees' },
      { key: 'tenancy.roles.manage', module: 'tenancy', description: 'Manage roles' },
      { key: 'tenancy.locations.manage', module: 'tenancy', description: 'Manage locations' },
      // Read keys from the fail-closed round (migration 0032); implied for custom
      // roles by implied-permissions.ts, listed here so an owner can grant them.
      {
        key: 'catalog.view',
        module: 'catalog',
        description: 'Read the menu: categories, products, tax profiles',
      },
      { key: 'venue.view', module: 'tenancy', description: 'Read locations, areas and tables' },
      { key: 'audit.view', module: 'tenancy', description: 'Read and export the audit log' },
      // Migration 0035. Deliberately NOT implied by payments.create for custom
      // roles (implied-permissions.ts only ever implies read keys): voiding
      // reverses counted money, so an owner grants it explicitly.
      {
        key: 'payments.void',
        module: 'payments',
        description: 'Void a payment before the order closes',
      },
    ];

    for (const p of defaults) {
      await this.db
        .insert(schema.permissions)
        .values({ id: crypto.randomUUID(), ...p, createdAt: new Date() })
        .onConflictDoNothing({ target: schema.permissions.key });
    }
  }
}
