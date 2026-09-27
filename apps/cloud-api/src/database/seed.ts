/**
 * Seed skripta za Ugostiteljski POS — demo podaci (Phase 2: POS Core).
 *
 * Kratko pokretanje (iz `apps/cloud-api`):
 *   pnpm db:seed
 *   # ili bez dotenv fajla:
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ugostiteljski_pos pnpm db:seed
 *
 * Skripta je idempotentna — bezbedno je pokretati više puta. Koristi prirodne
 * ključeve (slug/code/sku/...) i `onConflictDoNothing` da ne duplira redove.
 * Celokupno se izvršava u jednoj transakciji (rollback ako bilo šta pukne).
 *
 * Konvencije novca: svi iznosi su u minor jedinicama (RSD para = 1/100 dinara),
 * porez u basis points (2000 bps = 20% PDV). Poklapa se sa `order-pricing.ts`.
 */
// Unlike the running app (whose ConfigModule loads .env via dotenv), this
// script is a standalone ts-node entrypoint with no framework bootstrap —
// nothing else populates process.env from apps/cloud-api/.env. Without this,
// entitlement snapshot issuance below silently used an empty
// ENTITLEMENT_PRIVATE_KEY. Node's built-in loader (stable since 20.12/22.6);
// wrapped because CI/shell-exported-env runs have no .env file to find.
try {
  process.loadEnvFile();
} catch {
  // No .env in cwd — fine when DATABASE_URL etc. are already exported.
}

import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, and } from 'drizzle-orm';
import * as argon2 from 'argon2';
import { DEMO_EMPLOYEE_PASSWORD, hashPassword, hashPin } from './seed-credentials';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as schema from './schema';
import { calculateOrderItemTotals, sumTotals } from '../modules/orders/order-pricing';
import { Ed25519Service } from '../modules/subscription/crypto/ed25519.service';
import { EntitlementSignerService } from '../modules/subscription/entitlement-signer.service';
import { ALL_MODULES } from '@pos/module-registry';

// ---------------------------------------------------------------------------
// Minimalan .env loader (bez dotenv zavisnosti). .env je gitignored.
// ---------------------------------------------------------------------------
function loadDotEnv(): void {
  try {
    const envPath = path.join(__dirname, '..', '..', '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && !(m[1] in process.env)) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
      }
    }
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Pomoćne funkcije
// ---------------------------------------------------------------------------
const rsd = (amount: number): number => Math.round(amount * 100); // dinar -> para
const now = (): Date => new Date();
const uuid = (): string => crypto.randomUUID();

/** Business date (YYYY-MM-DD) u TZ lokacije. */
function businessDateInTz(timezone = 'Europe/Belgrade'): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

type Tx = any;

/** Vrati prvi red koji zadovoljava `find`, inače kreiraj preko `create`. */
async function getOrCreate<T = any>(
  find: () => Promise<T[]>,
  create: () => Promise<T[]>
): Promise<T> {
  const existing = await find();
  if (existing.length > 0) return existing[0];
  const created = await create();
  return created[0];
}

// ---------------------------------------------------------------------------
// Seed — plans & permissions (tenant-less)
// ---------------------------------------------------------------------------
const PERMISSION_DEFAULTS: Array<{ key: string; module: string; description: string }> = [
  { key: 'pos.orders.create', module: 'pos', description: 'Create orders' },
  { key: 'pos.orders.read', module: 'pos', description: 'View orders' },
  { key: 'pos.orders.update', module: 'pos', description: 'Update orders' },
  { key: 'pos.orders.void', module: 'pos', description: 'Void orders' },
  { key: 'pos.payments.create', module: 'pos', description: 'Process payments' },
  { key: 'pos.payments.refund', module: 'pos', description: 'Refund payments' },
  { key: 'pos.tables.manage', module: 'pos', description: 'Manage table status' },
  { key: 'pos.cash.drawer', module: 'pos', description: 'Open cash drawer' },
  { key: 'inventory.stock.read', module: 'inventory', description: 'View stock levels' },
  { key: 'inventory.stock.adjust', module: 'inventory', description: 'Adjust stock' },
  { key: 'inventory.transfers.create', module: 'inventory', description: 'Create transfers' },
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
  { key: 'kds.orders.view', module: 'kds', description: 'View KDS orders' },
  { key: 'kds.orders.bump', module: 'kds', description: 'Bump/complete KDS orders' },
  { key: 'kds.stations.manage', module: 'kds', description: 'Manage kitchen stations' },
  { key: 'analytics.reports.view', module: 'analytics', description: 'View reports' },
  { key: 'analytics.reports.export', module: 'analytics', description: 'Export reports' },
  {
    key: 'owner.dashboard.view',
    module: 'analytics',
    description: 'View owner cross-location dashboard/analytics',
  },
  {
    key: 'owner.restaurants.view',
    module: 'analytics',
    description: 'View owner restaurants (locations) list/detail',
  },
  {
    key: 'fiscalization.invoices.create',
    module: 'fiscalization',
    description: 'Create fiscal invoices',
  },
  { key: 'fiscalization.zreports', module: 'fiscalization', description: 'Z-reports' },
  { key: 'tenancy.users.manage', module: 'tenancy', description: 'Manage employees' },
  { key: 'tenancy.roles.manage', module: 'tenancy', description: 'Manage roles' },
  { key: 'tenancy.locations.manage', module: 'tenancy', description: 'Manage locations' },
  {
    key: 'tenancy.modules.manage',
    module: 'tenancy',
    description:
      'Manage tenant-level and location-level module enable/disable settings (local-tenant-disable / location-disable precedence tiers)',
  },
  // --- RBAC enforcement round (@RequirePermission across controllers) ---
  {
    key: 'catalog.manage',
    module: 'catalog',
    description: 'Manage catalog (tax profiles, categories, products, modifiers, price lists)',
  },
  { key: 'orders.create', module: 'orders', description: 'Create orders' },
  { key: 'orders.read', module: 'orders', description: 'List orders and view order detail' },
  { key: 'orders.add_item', module: 'orders', description: 'Add items to an order' },
  {
    key: 'orders.send',
    module: 'orders',
    description: 'Send order to kitchen, change status, close order',
  },
  { key: 'orders.cancel_sent_item', module: 'orders', description: 'Void a sent order item' },
  { key: 'orders.cancel_order', module: 'orders', description: 'Cancel an order' },
  { key: 'orders.discount', module: 'orders', description: 'Apply a discount to an order' },
  {
    key: 'settings.manage',
    module: 'tenancy',
    description: 'Manage tenant/location/area/table settings and payment methods',
  },
  { key: 'payments.create', module: 'payments', description: 'Capture a payment' },
  { key: 'payments.view', module: 'payments', description: 'View a single payment by id' },
  { key: 'cash_shifts.open', module: 'payments', description: 'Open a cash session' },
  { key: 'cash_shifts.close', module: 'payments', description: 'Close a cash session' },
  {
    key: 'cash_shifts.approve_difference',
    module: 'payments',
    description: 'Reconcile/approve a cash session difference',
  },
  { key: 'cash_shifts.cash_in', module: 'payments', description: 'Record a cash session movement' },
  { key: 'kds.manage_station', module: 'kds', description: 'Create/update kitchen stations' },
  { key: 'kds.bump_ticket', module: 'kds', description: 'Bump a KDS ticket item' },
  {
    key: 'kds.recall_ticket',
    module: 'kds',
    description: 'Recall a ready KDS ticket item back to preparing',
  },
  {
    key: 'inventory.settings.manage',
    module: 'inventory',
    description: 'Manage units of measure and warehouses',
  },
  { key: 'procurement.supplier.create', module: 'procurement', description: 'Create a supplier' },
  { key: 'procurement.supplier.update', module: 'procurement', description: 'Update a supplier' },
  { key: 'inventory.item.create', module: 'inventory', description: 'Create an inventory product' },
  { key: 'inventory.item.update', module: 'inventory', description: 'Update an inventory product' },
  {
    key: 'inventory.item.deactivate',
    module: 'inventory',
    description: 'Deactivate an inventory product',
  },
  {
    key: 'inventory.opening_balance.create',
    module: 'inventory',
    description: 'Set opening balance for an inventory product',
  },
  {
    key: 'inventory.adjustment.create',
    module: 'inventory',
    description: 'Record stock adjustment/wastage/transfer/count',
  },
  { key: 'procurement.po.create', module: 'procurement', description: 'Create a purchase order' },
  {
    key: 'procurement.po.update_draft',
    module: 'procurement',
    description: 'Update a draft purchase order',
  },
  { key: 'procurement.po.cancel', module: 'procurement', description: 'Cancel a purchase order' },
  { key: 'procurement.po.submit', module: 'procurement', description: 'Submit a purchase order' },
  {
    key: 'procurement.goods_receipt.post',
    module: 'procurement',
    description: 'Post a goods receipt / purchase order receiving',
  },
  {
    key: 'procurement.goods_receipt.create',
    module: 'procurement',
    description: 'Create a stock receipt',
  },
  {
    key: 'notifications.view',
    module: 'notifications',
    description: 'View in-app notifications and delivery status',
  },
  {
    key: 'notifications.manage_preferences',
    module: 'notifications',
    description: 'Manage own/tenant notification preferences',
  },
  {
    key: 'notifications.rules.manage',
    module: 'notifications',
    description: 'Create/update/disable notification rules',
  },
  // --- Shifts and roster (C2) — deliberately NOT cash_shifts.* / shifts.* to
  // avoid colliding with the existing cash-session permission vocabulary
  // (see docs/superpowers/plans/2026-09-14-c2-shifts.md, Open Question 6).
  {
    key: 'work_shifts.clock',
    module: 'payments',
    description: 'Clock a shift in/out for yourself',
  },
  {
    key: 'work_shifts.manage',
    module: 'payments',
    description: 'Clock in/out or force-close shifts on behalf of others; list all shifts',
  },
  { key: 'roster.manage', module: 'payments', description: 'Create/cancel roster entries' },
  { key: 'roster.view', module: 'payments', description: 'View roster entries' },
  // --- Fail-closed round (2026-09-27): every authenticated route now names a
  // permission (require-permission-coverage.spec.ts). Migration 0032 inserts these
  // for deployed databases and grants them to the roles that already used the routes.
  {
    key: 'catalog.view',
    module: 'catalog',
    description: 'Read the menu: categories, products, tax profiles',
  },
  {
    key: 'venue.view',
    module: 'tenancy',
    description: 'Read locations, areas and tables',
  },
  { key: 'audit.view', module: 'tenancy', description: 'Read and export the audit log' },
];

const PLANS: Array<{
  code: string;
  name: string;
  priceMonthlyCents: number;
  features: Record<string, unknown>;
}> = [
  {
    code: 'free',
    name: 'Besplatni',
    priceMonthlyCents: 0,
    features: { locations: 1, devices: 1, kds: false, fiscal: false },
  },
  {
    code: 'starter',
    name: 'Start',
    priceMonthlyCents: 1990,
    features: { locations: 1, devices: 2, kds: false, fiscal: true },
  },
  {
    code: 'pro',
    name: 'Pro',
    priceMonthlyCents: 4990,
    features: { locations: 3, devices: 5, kds: true, fiscal: true },
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    priceMonthlyCents: 12990,
    features: { locations: 0, devices: 0, kds: true, fiscal: true, unlimited: true },
  },
];

// ---------------------------------------------------------------------------
// Seed — tenant graph
// ---------------------------------------------------------------------------
async function seedTenantGraph(tx: Tx) {
  const ts = now();
  const created = {
    tenant: false,
    legalEntity: false,
    location: false,
    areas: 0,
    tables: 0,
  };

  // --- Tenant ---
  const tenant = await getOrCreate(
    () => tx.select().from(schema.tenants).where(eq(schema.tenants.slug, 'demo')).limit(1),
    () =>
      tx
        .insert(schema.tenants)
        .values({
          id: uuid(),
          name: 'Demo Restoran & Bar',
          slug: 'demo',
          branding: {
            primaryColor: '#C0392B',
            secondaryColor: '#2C3E50',
            logoUrl: '',
            accentColor: '#E67E22',
          },
          status: 'active',
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );
  created.tenant = true;

  // --- Legal entity ---
  const legalEntity = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.legalEntities)
        .where(
          and(
            eq(schema.legalEntities.tenantId, tenant.id),
            eq(schema.legalEntities.name, 'Demo Restoran d.o.o.')
          )
        )
        .limit(1),
    () =>
      tx
        .insert(schema.legalEntities)
        .values({
          id: uuid(),
          tenantId: tenant.id,
          name: 'Demo Restoran d.o.o.',
          type: 'llc',
          taxId: '123456789',
          registrationNumber: 'RS-21012345',
          address: { street: 'Terazije 23', city: 'Beograd', zip: '11000', country: 'RS' },
          contactEmail: 'office@demo.rs',
          contactPhone: '+381 11 234 5678',
          isDefault: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );
  created.legalEntity = true;

  // --- Location ---
  const location = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.locations)
        .where(and(eq(schema.locations.tenantId, tenant.id), eq(schema.locations.code, 'LOC1')))
        .limit(1),
    () =>
      tx
        .insert(schema.locations)
        .values({
          id: uuid(),
          tenantId: tenant.id,
          legalEntityId: legalEntity.id,
          name: 'Demo Restoran — Terazije',
          code: 'LOC1',
          type: 'restaurant',
          address: { street: 'Terazije 23', city: 'Beograd', zip: '11000', country: 'RS' },
          timezone: 'Europe/Belgrade',
          currency: 'RSD',
          language: 'sr-Latn',
          settings: { receiptFooter: 'Hvala na poseti!', autoSendToKitchen: true },
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );
  created.location = true;

  // --- Areas & tables ---
  const areaSpecs: Array<{
    code: string;
    name: string;
    type: 'dining_room' | 'terrace' | 'bar';
    order: number;
    tables: Array<{ n: number; cap: number }>;
  }> = [
    {
      code: 'SALA',
      name: 'Sala',
      type: 'dining_room',
      order: 1,
      tables: [
        { n: 1, cap: 4 },
        { n: 2, cap: 4 },
        { n: 3, cap: 4 },
        { n: 4, cap: 4 },
        { n: 5, cap: 2 },
        { n: 6, cap: 2 },
        { n: 7, cap: 6 },
        { n: 8, cap: 6 },
      ],
    },
    {
      code: 'TERASA',
      name: 'Terasa',
      type: 'terrace',
      order: 2,
      tables: [
        { n: 1, cap: 4 },
        { n: 2, cap: 4 },
        { n: 3, cap: 4 },
        { n: 4, cap: 2 },
      ],
    },
    {
      code: 'SANK',
      name: 'Šank',
      type: 'bar',
      order: 3,
      tables: [
        { n: 1, cap: 1 },
        { n: 2, cap: 1 },
      ],
    },
  ];

  for (const spec of areaSpecs) {
    const area = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.areas)
          .where(and(eq(schema.areas.locationId, location.id), eq(schema.areas.code, spec.code)))
          .limit(1),
      () =>
        tx
          .insert(schema.areas)
          .values({
            id: uuid(),
            locationId: location.id,
            name: spec.name,
            code: spec.code,
            type: spec.type,
            displayOrder: spec.order,
            settings: {},
            isActive: true,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
    created.areas += 1;

    // Simple grid layout per area (4 columns, generous spacing) so the floor-plan screen
    // shows an actual room instead of a straight line -- the previous `{x: t.n * 40, y:
    // spec.order * 40}` put every table in one area on the same Y, differing only by
    // table number on X.
    const FLOOR_PLAN_COLUMNS = 4;
    const FLOOR_PLAN_SPACING = 170;
    const FLOOR_PLAN_OFFSET = 90;

    for (const [index, t] of spec.tables.entries()) {
      const position = {
        x: FLOOR_PLAN_OFFSET + (index % FLOOR_PLAN_COLUMNS) * FLOOR_PLAN_SPACING,
        y: FLOOR_PLAN_OFFSET + Math.floor(index / FLOOR_PLAN_COLUMNS) * FLOOR_PLAN_SPACING,
      };
      const table = await getOrCreate(
        () =>
          tx
            .select()
            .from(schema.tables)
            .where(and(eq(schema.tables.areaId, area.id), eq(schema.tables.number, t.n)))
            .limit(1),
        () =>
          tx
            .insert(schema.tables)
            .values({
              id: uuid(),
              areaId: area.id,
              number: t.n,
              name: `${spec.name} — sto ${t.n}`,
              capacity: t.cap,
              status: 'available',
              position,
              settings: {},
              isActive: true,
              createdAt: ts,
              updatedAt: ts,
            })
            .returning()
      );
      // Presentation-only field, safe to always keep in sync with the layout above even on
      // a re-run against an already-seeded database (getOrCreate itself only finds-or-creates
      // the row; it never updates an existing one).
      await tx
        .update(schema.tables)
        .set({ position, updatedAt: ts })
        .where(eq(schema.tables.id, table.id));
      created.tables += 1;
    }
  }

  return { tenant, legalEntity, location, created };
}

// ---------------------------------------------------------------------------
// Seed — catalog (tax, categories, products, modifiers, price lists)
// ---------------------------------------------------------------------------
async function seedCatalog(tx: Tx, tenantId: string, locationId: string) {
  const ts = now();

  // --- Tax profiles ---
  const vat20 = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.taxProfiles)
        .where(and(eq(schema.taxProfiles.tenantId, tenantId), eq(schema.taxProfiles.code, 'VAT20')))
        .limit(1),
    () =>
      tx
        .insert(schema.taxProfiles)
        .values({
          id: uuid(),
          tenantId,
          code: 'VAT20',
          name: 'PDV 20%',
          rateBps: 2000,
          rateType: 'standard',
          isDefault: true,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );
  const vat10 = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.taxProfiles)
        .where(and(eq(schema.taxProfiles.tenantId, tenantId), eq(schema.taxProfiles.code, 'VAT10')))
        .limit(1),
    () =>
      tx
        .insert(schema.taxProfiles)
        .values({
          id: uuid(),
          tenantId,
          code: 'VAT10',
          name: 'PDV 10%',
          rateBps: 1000,
          rateType: 'reduced',
          isDefault: false,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );

  // --- Categories ---
  const catSpecs: Array<{
    code: string;
    name: string;
    order: number;
    color: string;
    icon: string;
  }> = [
    { code: 'HOT', name: 'Topli napitci', order: 1, color: '#A0522D', icon: 'coffee' },
    { code: 'COLD', name: 'Hladni napitci', order: 2, color: '#1E90FF', icon: 'glass' },
    { code: 'PIZZA', name: 'Pice', order: 3, color: '#D2691E', icon: 'pizza' },
    { code: 'GRILL', name: 'Roštilj', order: 4, color: '#8B0000', icon: 'meat' },
    { code: 'DES', name: 'Dezerti', order: 5, color: '#C71585', icon: 'cake' },
  ];
  const cats: Record<string, any> = {};
  for (const c of catSpecs) {
    cats[c.code] = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.categories)
          .where(and(eq(schema.categories.tenantId, tenantId), eq(schema.categories.code, c.code)))
          .limit(1),
      () =>
        tx
          .insert(schema.categories)
          .values({
            id: uuid(),
            tenantId,
            code: c.code,
            name: c.name,
            displayOrder: c.order,
            color: c.color,
            icon: c.icon,
            isActive: true,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
  }

  // --- Modifier groups & modifiers ---
  const modSpecs: Array<{
    code: string;
    name: string;
    min: number;
    max: number;
    required: boolean;
    order: number;
    modifiers: Array<{ name: string; delta: number; isDefault?: boolean; order: number }>;
  }> = [
    {
      code: 'SIZE',
      name: 'Veličina',
      min: 0,
      max: 1,
      required: false,
      order: 1,
      modifiers: [
        { name: 'Mala', delta: 0, isDefault: true, order: 1 },
        { name: 'Srednja', delta: rsd(100), order: 2 },
        { name: 'Velika', delta: rsd(200), order: 3 },
      ],
    },
    {
      code: 'MILK',
      name: 'Mleko',
      min: 1,
      max: 1,
      required: true,
      order: 2,
      modifiers: [
        { name: 'Bez mleka', delta: 0, isDefault: true, order: 1 },
        { name: 'Kravlje', delta: 0, order: 2 },
        { name: 'Ovseno', delta: rsd(50), order: 3 },
        { name: 'Bademovo', delta: rsd(80), order: 4 },
      ],
    },
    {
      code: 'CRUST',
      name: 'Vrsta kore',
      min: 1,
      max: 1,
      required: true,
      order: 3,
      modifiers: [
        { name: 'Klasična', delta: 0, isDefault: true, order: 1 },
        { name: 'Integralna', delta: rsd(60), order: 2 },
      ],
    },
    {
      code: 'EXTRAS',
      name: 'Dodaci',
      min: 0,
      max: 3,
      required: false,
      order: 4,
      modifiers: [
        { name: 'Extra kačkavalj', delta: rsd(150), order: 1 },
        { name: 'Pecurke', delta: rsd(100), order: 2 },
        { name: 'Pepperoni', delta: rsd(180), order: 3 },
      ],
    },
  ];
  const modGroups: Record<string, any> = {};
  for (const g of modSpecs) {
    const group = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.modifierGroups)
          .where(
            and(
              eq(schema.modifierGroups.tenantId, tenantId),
              eq(schema.modifierGroups.code, g.code)
            )
          )
          .limit(1),
      () =>
        tx
          .insert(schema.modifierGroups)
          .values({
            id: uuid(),
            tenantId,
            code: g.code,
            name: g.name,
            minSelect: g.min,
            maxSelect: g.max,
            isRequired: g.required,
            displayOrder: g.order,
            isActive: true,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
    for (const m of g.modifiers) {
      await tx
        .insert(schema.modifiers)
        .values({
          id: uuid(),
          groupId: group.id,
          name: m.name,
          priceDeltaMinor: m.delta,
          isDefault: !!m.isDefault,
          displayOrder: m.order,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .onConflictDoNothing();
    }
    modGroups[g.code] = group;
  }

  // --- Products ---
  const productSpecs: Array<{
    sku: string;
    name: string;
    cat: string;
    price: number;
    tax: any;
    station: string;
    prep: number;
    allergens?: string[];
    tags?: string[];
    order: number;
  }> = [
    {
      sku: 'B-ESPR',
      name: 'Espresso',
      cat: 'HOT',
      price: rsd(180),
      tax: vat20,
      station: 'Beverages',
      prep: 2,
      allergens: [],
      tags: ['coffee'],
      order: 1,
    },
    {
      sku: 'B-CAPP',
      name: 'Kapučino',
      cat: 'HOT',
      price: rsd(250),
      tax: vat20,
      station: 'Beverages',
      prep: 3,
      allergens: ['milk'],
      tags: ['coffee'],
      order: 2,
    },
    {
      sku: 'B-LATT',
      name: 'Latte',
      cat: 'HOT',
      price: rsd(280),
      tax: vat20,
      station: 'Beverages',
      prep: 3,
      allergens: ['milk'],
      tags: ['coffee'],
      order: 3,
    },
    {
      sku: 'B-COKE',
      name: 'Coca-Cola',
      cat: 'COLD',
      price: rsd(220),
      tax: vat20,
      station: 'Beverages',
      prep: 1,
      allergens: [],
      tags: ['soda'],
      order: 4,
    },
    {
      sku: 'B-WATER',
      name: 'Mineralna voda',
      cat: 'COLD',
      price: rsd(180),
      tax: vat10,
      station: 'Beverages',
      prep: 1,
      allergens: [],
      tags: ['water'],
      order: 5,
    },
    {
      sku: 'P-MARG',
      name: 'Pica Margarita',
      cat: 'PIZZA',
      price: rsd(850),
      tax: vat10,
      station: 'Kitchen',
      prep: 20,
      allergens: ['gluten', 'milk'],
      tags: ['pizza'],
      order: 6,
    },
    {
      sku: 'P-CAPR',
      name: 'Pica Kaprićoza',
      cat: 'PIZZA',
      price: rsd(980),
      tax: vat10,
      station: 'Kitchen',
      prep: 22,
      allergens: ['gluten', 'milk'],
      tags: ['pizza'],
      order: 7,
    },
    {
      sku: 'G-CEVAP',
      name: 'Ćevapi (10)',
      cat: 'GRILL',
      price: rsd(690),
      tax: vat10,
      station: 'Kitchen',
      prep: 15,
      allergens: [],
      tags: ['grill'],
      order: 8,
    },
    {
      sku: 'G-PILE',
      name: 'Piletina na žaru',
      cat: 'GRILL',
      price: rsd(1150),
      tax: vat10,
      station: 'Kitchen',
      prep: 25,
      allergens: [],
      tags: ['grill'],
      order: 9,
    },
    {
      sku: 'D-TIRA',
      name: 'Tiramisu',
      cat: 'DES',
      price: rsd(320),
      tax: vat20,
      station: 'Pastry',
      prep: 2,
      allergens: ['egg', 'milk', 'gluten'],
      tags: ['dessert'],
      order: 10,
    },
  ];

  const products: Record<string, any> = {};
  for (const p of productSpecs) {
    const product = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.products)
          .where(and(eq(schema.products.tenantId, tenantId), eq(schema.products.sku, p.sku)))
          .limit(1),
      () =>
        tx
          .insert(schema.products)
          .values({
            id: uuid(),
            tenantId,
            categoryId: cats[p.cat].id,
            taxProfileId: p.tax.id,
            sku: p.sku,
            name: p.name,
            status: 'active',
            basePriceMinor: p.price,
            currency: 'RSD',
            isSoldByWeight: false,
            kitchenStation: p.station,
            preparationMinutes: p.prep,
            allergens: p.allergens ?? [],
            tags: p.tags ?? [],
            displayOrder: p.order,
            metadata: {},
            isActive: true,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
    products[p.sku] = product;
  }

  // --- Variants ---
  const coke = products['B-COKE'];
  await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.productVariants)
        .where(
          and(
            eq(schema.productVariants.productId, coke.id),
            eq(schema.productVariants.name, '0.33 l')
          )
        )
        .limit(1),
    () =>
      tx
        .insert(schema.productVariants)
        .values({
          id: uuid(),
          productId: coke.id,
          name: '0.33 l',
          sku: 'B-COKE-033',
          priceDeltaMinor: 0,
          isDefault: true,
          displayOrder: 1,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );
  await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.productVariants)
        .where(
          and(
            eq(schema.productVariants.productId, coke.id),
            eq(schema.productVariants.name, '0.5 l')
          )
        )
        .limit(1),
    () =>
      tx
        .insert(schema.productVariants)
        .values({
          id: uuid(),
          productId: coke.id,
          name: '0.5 l',
          sku: 'B-COKE-050',
          priceDeltaMinor: rsd(80),
          isDefault: false,
          displayOrder: 2,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );

  // --- Assign modifier groups to products ---
  const linkGroup = (product: any, group: any, order: number) =>
    tx
      .insert(schema.productModifierGroups)
      .values({ productId: product.id, groupId: group.id, displayOrder: order })
      .onConflictDoNothing();

  await linkGroup(products['B-ESPR'], modGroups.SIZE, 1);
  await linkGroup(products['B-ESPR'], modGroups.MILK, 2);
  await linkGroup(products['B-CAPP'], modGroups.SIZE, 1);
  await linkGroup(products['B-CAPP'], modGroups.MILK, 2);
  await linkGroup(products['B-LATT'], modGroups.SIZE, 1);
  await linkGroup(products['B-LATT'], modGroups.MILK, 2);
  await linkGroup(products['P-MARG'], modGroups.CRUST, 1);
  await linkGroup(products['P-MARG'], modGroups.EXTRAS, 2);
  await linkGroup(products['P-CAPR'], modGroups.CRUST, 1);
  await linkGroup(products['P-CAPR'], modGroups.EXTRAS, 2);

  // --- Price list ---
  const priceList = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.priceLists)
        .where(
          and(eq(schema.priceLists.tenantId, tenantId), eq(schema.priceLists.code, 'STANDARD'))
        )
        .limit(1),
    () =>
      tx
        .insert(schema.priceLists)
        .values({
          id: uuid(),
          tenantId,
          locationId,
          code: 'STANDARD',
          name: 'Standardna cena',
          scope: 'location',
          currency: 'RSD',
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );
  for (const p of productSpecs) {
    await tx
      .insert(schema.priceListItems)
      .values({
        id: uuid(),
        priceListId: priceList.id,
        productId: products[p.sku].id,
        priceMinor: products[p.sku].basePriceMinor,
        createdAt: ts,
        updatedAt: ts,
      })
      .onConflictDoNothing();
  }

  return { vat20, vat10, cats, modGroups, products, priceList };
}

// ---------------------------------------------------------------------------
// Seed — RBAC (roles, employees) & subscription
// ---------------------------------------------------------------------------
async function seedRbacAndSubscription(tx: Tx, tenantId: string, locationId: string) {
  const ts = now();

  // --- Payment methods ---
  const payMethods: Record<string, any> = {};
  const pmSpecs: Array<{ code: string; name: string; type: any; ref: boolean; order: number }> = [
    { code: 'CASH', name: 'Gotovina', type: 'cash', ref: false, order: 1 },
    { code: 'CARD', name: 'Kartica', type: 'card', ref: true, order: 2 },
    { code: 'VOUCHER', name: 'Vaučer', type: 'voucher', ref: true, order: 3 },
  ];
  for (const m of pmSpecs) {
    payMethods[m.code] = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.paymentMethods)
          .where(
            and(
              eq(schema.paymentMethods.tenantId, tenantId),
              eq(schema.paymentMethods.code, m.code)
            )
          )
          .limit(1),
      () =>
        tx
          .insert(schema.paymentMethods)
          .values({
            id: uuid(),
            tenantId,
            code: m.code,
            name: m.name,
            type: m.type,
            isActive: true,
            requiresReference: m.ref,
            displayOrder: m.order,
            settings: {},
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
  }

  // --- Roles ---
  const roles: Record<string, any> = {};
  const roleSpecs: Array<{
    key: string;
    name: string;
    isSystem: boolean;
    perms: string[];
    desc: string;
  }> = [
    { key: 'owner', name: 'Owner', isSystem: true, perms: [], desc: 'Vlasnik — pun pristup' },
    { key: 'admin', name: 'Admin', isSystem: true, perms: [], desc: 'Administrator — pun pristup' },
    {
      key: 'cashier',
      name: 'Kasir',
      isSystem: false,
      perms: [
        'orders.create',
        'orders.read',
        'orders.add_item',
        'orders.send',
        'orders.cancel_sent_item',
        'orders.cancel_order',
        'payments.create',
        'payments.view',
        'cash_shifts.open',
        'cash_shifts.close',
        'cash_shifts.cash_in',
        'work_shifts.clock',
        'roster.view',
        'catalog.view',
        'venue.view',
        'pos.tables.manage',
      ],
      desc: 'Kasir — prodaja i plaćanja',
    },
    {
      key: 'waiter',
      name: 'Konobar',
      isSystem: false,
      perms: [
        'orders.create',
        'orders.read',
        'orders.add_item',
        'orders.send',
        'work_shifts.clock',
        'roster.view',
        'catalog.view',
        'venue.view',
        'pos.tables.manage',
      ],
      desc: 'Konobar — prijem narudžbina',
    },
    {
      // Assigned only to the per-tenant "QR Gost" pseudo-employee GuestService
      // mints (get-or-create, not seeded here so it also exists for tenants
      // created after this file last ran) -- see guest.service.ts. Deliberately
      // excludes orders.read: a guest session must be able to place ITS OWN
      // order without being able to list every order at the location.
      key: 'qr_guest',
      name: 'QR Gost',
      isSystem: false,
      perms: ['orders.create', 'orders.add_item', 'orders.send', 'catalog.view'],
      desc: 'Samostalno naručivanje putem QR koda — bez pristupa tuđim narudžbama',
    },
  ];
  for (const r of roleSpecs) {
    const role = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.roles)
          .where(and(eq(schema.roles.tenantId, tenantId), eq(schema.roles.name, r.name)))
          .limit(1),
      () =>
        tx
          .insert(schema.roles)
          .values({
            id: uuid(),
            tenantId,
            name: r.name,
            description: r.desc,
            isSystem: r.isSystem,
            permissions: {},
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
    roles[r.key] = role;
    // Upiši i jsonb blob (sistem prepoznaje i taj oblik).
    if (r.perms.length > 0) {
      const blob: Record<string, boolean> = {};
      for (const k of r.perms) blob[k] = true;
      await tx.update(schema.roles).set({ permissions: blob }).where(eq(schema.roles.id, role.id));
    }
    for (const k of r.perms) {
      await tx
        .insert(schema.rolePermissions)
        .values({ roleId: role.id, permissionKey: k, grantedAt: ts })
        .onConflictDoNothing();
    }
  }

  // --- Employees ---
  const employees: Record<string, any> = {};
  const empSpecs: Array<{
    code: string;
    first: string;
    last: string;
    email: string;
    role: string;
  }> = [
    { code: 'EMP001', first: 'Marko', last: 'Marković', email: 'marko@demo.rs', role: 'owner' },
    {
      code: 'EMP002',
      first: 'Jelena',
      last: 'Jovanović',
      email: 'jelena@demo.rs',
      role: 'cashier',
    },
    { code: 'EMP003', first: 'Nikola', last: 'Nikolić', email: 'nikola@demo.rs', role: 'waiter' },
  ];
  for (const e of empSpecs) {
    // Hashed here rather than inside the insert callback below: that callback
    // is synchronous, and argon2 is not.
    const passwordHash = await hashPassword(DEMO_EMPLOYEE_PASSWORD);
    const emp = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.employees)
          .where(
            and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.employeeCode, e.code))
          )
          .limit(1),
      () =>
        tx
          .insert(schema.employees)
          .values({
            id: uuid(),
            tenantId,
            locationId,
            email: e.email,
            firstName: e.first,
            lastName: e.last,
            employeeCode: e.code,
            pinHash: hashPin('1234'),
            // Every seeded employee gets one, not just the owner: admin-web
            // gates on role, so testing what a cashier or a waiter may NOT do
            // needs an account for each of them.
            passwordHash,
            isActive: true,
            hiredAt: ts,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
    employees[e.role] = emp;
    await tx
      .insert(schema.employeeRoles)
      .values({ employeeId: emp.id, roleId: roles[e.role].id, assignedAt: ts })
      .onConflictDoNothing();
  }

  // --- Subscription (Pro) ---
  const plan = await tx.select().from(schema.plans).where(eq(schema.plans.code, 'pro')).limit(1);
  if (plan.length > 0) {
    const existingSub = await tx
      .select()
      .from(schema.subscriptions)
      .where(
        and(
          eq(schema.subscriptions.tenantId, tenantId),
          eq(schema.subscriptions.planId, plan[0].id)
        )
      )
      .limit(1);
    let subscription = existingSub[0];
    if (!subscription) {
      const [inserted] = await tx
        .insert(schema.subscriptions)
        .values({
          id: uuid(),
          tenantId,
          planId: plan[0].id,
          status: 'active',
          currentPeriodStart: ts,
          currentPeriodEnd: new Date(ts.getTime() + 30 * 24 * 60 * 60 * 1000),
          cancelAtPeriodEnd: false,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning();
      subscription = inserted;
    }

    // --- Entitlement snapshot ---
    // SubscriptionSnapshotGuard (subscription.guard.ts) requires a valid,
    // signed entitlement snapshot on every authenticated request past login
    // -- the subscription row above is necessary but not sufficient. Without
    // this, the seeded tenant's first real request after logging in 402s
    // with "No active subscription. Subscription required." even though a
    // subscription genuinely exists (this is what admin-web's "Session
    // bootstrap failed (402)" traced back to). Mirrors
    // CentralSubscriptionService.issueSnapshotFor's shape, with two
    // deliberate simplifications: (a) this plan row's `features` predates
    // the module registry (the object literal above --
    // `{ locations, devices, kds, fiscal }` -- not the string[] of module
    // keys `CentralPlanService.findRawById` normalizes to), so rather than
    // reconciling two incompatible shapes, every module is entitled here --
    // the right call for a demo 'pro' tenant regardless; (b) no
    // revision-conflict retry loop, since this is a single-writer seed
    // script, not a concurrent API path.
    const existingSnapshot = await tx
      .select()
      .from(schema.entitlementSnapshots)
      .where(eq(schema.entitlementSnapshots.tenantId, tenantId))
      .limit(1);
    if (existingSnapshot.length === 0) {
      const privateKey = process.env.ENTITLEMENT_PRIVATE_KEY;
      const publicKey = process.env.ENTITLEMENT_KEY_PUBLIC;
      const keyId = process.env.ENTITLEMENT_KEY_ID || 'default';
      if (!privateKey || !publicKey) {
        console.warn(
          '[seed] ENTITLEMENT_PRIVATE_KEY/ENTITLEMENT_KEY_PUBLIC not set -- skipping ' +
            'entitlement snapshot; every login for this tenant will 402 until one is issued.'
        );
      } else {
        // EntitlementService.verifySnapshot looks up the signing key in the
        // entitlement_public_keys TABLE (by key_id + is_active) -- it does
        // NOT trust config's ENTITLEMENT_KEY_PUBLIC directly at verify time.
        // That table is normally populated by CentralEntitlementKeyService's
        // rotate() through a central-admin action; nothing registers it
        // automatically at boot. Without this insert, a snapshot signed with
        // the configured key still fails verification with "No active
        // public key for key_id: <keyId>" -- the second half of the 402
        // this seed traced through (issueSnapshot succeeding was not
        // enough). onConflictDoNothing: a second seed run must not clobber
        // a key an operator has since rotated by hand.
        await tx
          .insert(schema.entitlementPublicKeys)
          .values({
            id: uuid(),
            keyId,
            publicKey,
            algorithm: 'Ed25519',
            isActive: true,
            createdAt: ts,
          })
          .onConflictDoNothing({ target: schema.entitlementPublicKeys.keyId });

        const signer = new EntitlementSignerService(new Ed25519Service());
        const moduleEntitlements = Object.keys(ALL_MODULES).map((moduleId) => ({
          moduleId,
          entitled: true,
        }));
        const features = moduleEntitlements.map((m) => m.moduleId);
        const validFrom = subscription.currentPeriodStart ?? ts;
        const validUntil =
          subscription.currentPeriodEnd ?? new Date(ts.getTime() + 30 * 24 * 60 * 60 * 1000);
        const signed = signer.sign(
          tenantId,
          subscription.id,
          'active',
          validFrom,
          validUntil,
          features,
          moduleEntitlements,
          { revision: 1, locationsLimit: null, usersLimit: null, privateKey, keyId }
        );
        await tx.insert(schema.entitlementSnapshots).values({
          id: uuid(),
          tenantId,
          subscriptionId: subscription.id,
          snapshotHash: signed.snapshotHash,
          payload: signed.payload,
          signature: signed.signature,
          issuerKeyId: signed.issuerKeyId,
          issuedAt: signed.issuedAt,
          expiresAt: signed.expiresAt,
          createdAt: ts,
        });
      }
    }
  }

  return { payMethods, roles, employees };
}

// ---------------------------------------------------------------------------
// Seed — KDS kitchen stations
// ---------------------------------------------------------------------------
async function seedKitchenStations(tx: Tx, tenantId: string, locationId: string) {
  const ts = now();
  const specs: Array<{
    code: string;
    name: string;
    order: number;
    settings: Record<string, unknown>;
  }> = [
    { code: 'Kitchen', name: 'Kuhinja', order: 1, settings: { showModifiers: true } },
    { code: 'Beverages', name: 'Piće', order: 2, settings: { showModifiers: true } },
    { code: 'Pastry', name: 'Poslastičarnica', order: 3, settings: { showModifiers: false } },
  ];
  const stations: Record<string, any> = {};
  for (const s of specs) {
    stations[s.code] = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.kitchenStations)
          .where(
            and(
              eq(schema.kitchenStations.tenantId, tenantId),
              eq(schema.kitchenStations.code, s.code)
            )
          )
          .limit(1),
      () =>
        tx
          .insert(schema.kitchenStations)
          .values({
            id: uuid(),
            tenantId,
            locationId,
            code: s.code,
            name: s.name,
            displayOrder: s.order,
            settings: s.settings,
            isActive: true,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
  }
  return stations;
}

// ---------------------------------------------------------------------------
// Seed — POS demo orderi, payments, cash session
// ---------------------------------------------------------------------------
async function seedPosDemo(
  tx: Tx,
  ctx: {
    tenantId: string;
    locationId: string;
    products: Record<string, any>;
    modGroups: Record<string, any>;
    payMethods: Record<string, any>;
    employees: Record<string, any>;
  }
) {
  const { tenantId, locationId, products, modGroups, payMethods, employees } = ctx;
  const ts = now();
  const bizDate = businessDateInTz('Europe/Belgrade');
  const VAT20 = 2000;
  const openOrders: Array<{ id: string; orderNumber: number; status: any; openedAt: Date }> = [];

  const area = await tx
    .select()
    .from(schema.areas)
    .where(and(eq(schema.areas.locationId, locationId), eq(schema.areas.code, 'SALA')))
    .limit(1);
  const tableSala = area.length
    ? await tx
        .select()
        .from(schema.tables)
        .where(and(eq(schema.tables.areaId, area[0].id), eq(schema.tables.number, 3)))
        .limit(1)
    : [];

  // ================= Order 1 — open dine-in =================
  {
    const orderId = uuid();
    const o1: any = {
      id: orderId,
      tenantId,
      locationId,
      tableId: tableSala.length ? tableSala[0].id : null,
      areaId: area.length ? area[0].id : null,
      employeeId: employees.waiter.id,
      orderNumber: 1,
      type: 'dine_in',
      status: 'open',
      guestCount: 4,
      currency: 'RSD',
      openedAt: ts,
      businessDate: bizDate,
      revision: 1,
      createdAt: ts,
      updatedAt: ts,
    };
    const items = [
      {
        product: products['B-ESPR'],
        name: 'Espresso',
        qty: 2,
        price: rsd(180),
        mods: [{ group: modGroups.MILK, name: 'Bez mleka', delta: 0 }],
        station: 'Beverages',
      },
      {
        product: products['B-CAPP'],
        name: 'Kapučino',
        qty: 1,
        price: rsd(250),
        mods: [{ group: modGroups.MILK, name: 'Ovseno', delta: rsd(50) }],
        station: 'Beverages',
      },
      {
        product: products['P-MARG'],
        name: 'Pica Margarita',
        qty: 1,
        price: rsd(850),
        mods: [
          { group: modGroups.CRUST, name: 'Klasična', delta: 0 },
          { group: modGroups.EXTRAS, name: 'Extra kačkavalj', delta: rsd(150) },
        ],
        station: 'Kitchen',
      },
      {
        product: products['G-CEVAP'],
        name: 'Ćevapi (10)',
        qty: 1,
        price: rsd(690),
        mods: [],
        station: 'Kitchen',
      },
    ];

    const lineTotals = items.map((it, idx) => {
      const totals = calculateOrderItemTotals({
        quantity: it.qty,
        unitPriceMinor: it.price,
        taxRateBps: VAT20,
        modifiers: it.mods.map((m) => ({ priceDeltaMinor: m.delta, quantity: 1 })),
      });
      return { ...it, idx, ...totals };
    });
    const orderTotals = sumTotals(lineTotals);
    Object.assign(o1, {
      subtotalMinor: orderTotals.subtotalMinor,
      taxMinor: orderTotals.taxMinor,
      discountMinor: orderTotals.discountMinor,
      tipMinor: 0,
      totalMinor: orderTotals.totalMinor,
      paidMinor: 0,
    });
    await tx.insert(schema.orders).values(o1);

    for (const lt of lineTotals) {
      const itemId = uuid();
      await tx.insert(schema.orderItems).values({
        id: itemId,
        orderId,
        productId: lt.product.id,
        productName: lt.name,
        quantity: lt.qty,
        unitPriceMinor: lt.price,
        taxRateBps: VAT20,
        taxMinor: lt.taxMinor,
        discountMinor: lt.discountMinor,
        lineTotalMinor: lt.totalMinor,
        status: 'sent',
        kitchenStation: lt.station,
        course: 1,
        displayOrder: lt.idx + 1,
        sentAt: ts,
        createdAt: ts,
        updatedAt: ts,
      });
      for (const m of lt.mods) {
        await tx.insert(schema.orderItemModifiers).values({
          id: uuid(),
          orderItemId: itemId,
          groupId: m.group.id,
          name: m.name,
          priceDeltaMinor: m.delta,
          quantity: 1,
          createdAt: ts,
        });
      }
    }
    // status history
    await tx.insert(schema.orderStatusHistory).values([
      {
        id: uuid(),
        orderId,
        fromStatus: null,
        toStatus: 'open',
        employeeId: employees.waiter.id,
        createdAt: ts,
      },
      {
        id: uuid(),
        orderId,
        fromStatus: 'open',
        toStatus: 'sent',
        employeeId: employees.waiter.id,
        createdAt: ts,
      },
    ]);
    // označi sto zauzetim
    if (tableSala.length) {
      await tx
        .update(schema.tables)
        .set({ status: 'occupied', updatedAt: ts })
        .where(eq(schema.tables.id, tableSala[0].id));
    }
    openOrders.push({ id: orderId, orderNumber: 1, status: 'open', openedAt: ts });
  }

  // ================= Order 2 — closed & paid =================
  const closedOrderId = uuid();
  const o2: any = {
    id: closedOrderId,
    tenantId,
    locationId,
    tableId: tableSala.length ? tableSala[0].id : null,
    areaId: area.length ? area[0].id : null,
    employeeId: employees.cashier.id,
    orderNumber: 2,
    type: 'dine_in',
    status: 'closed',
    guestCount: 2,
    currency: 'RSD',
    openedAt: ts,
    closedAt: new Date(ts.getTime() + 45 * 60000),
    businessDate: bizDate,
    revision: 4,
    createdAt: ts,
    updatedAt: ts,
  };

  const cokeVariants = await tx
    .select()
    .from(schema.productVariants)
    .where(eq(schema.productVariants.productId, products['B-COKE'].id));
  const coke05 = cokeVariants.find((v: any) => v.name === '0.5 l') ?? null;

  const o2items = [
    {
      product: products['B-COKE'],
      variant: coke05,
      name: 'Coca-Cola',
      qty: 2,
      price: rsd(300),
      mods: [],
      station: 'Beverages',
    },
    {
      product: products['P-CAPR'],
      name: 'Pica Kaprićoza',
      qty: 1,
      price: rsd(980),
      mods: [{ group: modGroups.CRUST, name: 'Integralna', delta: rsd(60) }],
      station: 'Kitchen',
      discountMinor: rsd(104),
    },
    {
      product: products['D-TIRA'],
      name: 'Tiramisu',
      qty: 2,
      price: rsd(320),
      mods: [],
      station: 'Pastry',
    },
  ];

  const o2lines = o2items.map((it, idx) => {
    const totals = calculateOrderItemTotals({
      quantity: it.qty,
      unitPriceMinor: it.price,
      taxRateBps: VAT20,
      discountMinor: it.discountMinor ?? 0,
      modifiers: it.mods.map((m) => ({ priceDeltaMinor: m.delta, quantity: 1 })),
    });
    return { ...it, idx, ...totals };
  });
  const o2totals = sumTotals(o2lines);
  Object.assign(o2, {
    subtotalMinor: o2totals.subtotalMinor,
    taxMinor: o2totals.taxMinor,
    discountMinor: o2totals.discountMinor,
    tipMinor: 0,
    totalMinor: o2totals.totalMinor,
    paidMinor: o2totals.totalMinor, // potpuno plaćeno
  });
  await tx.insert(schema.orders).values(o2);

  for (const lt of o2lines) {
    const itemId = uuid();
    await tx.insert(schema.orderItems).values({
      id: itemId,
      orderId: closedOrderId,
      productId: lt.product.id,
      variantId: lt.variant?.id ?? null,
      productName: lt.name,
      variantName: lt.variant ? lt.variant.name : null,
      quantity: lt.qty,
      unitPriceMinor: lt.price,
      taxRateBps: VAT20,
      taxMinor: lt.taxMinor,
      discountMinor: lt.discountMinor,
      lineTotalMinor: lt.totalMinor,
      status: 'served',
      kitchenStation: lt.station,
      course: 1,
      displayOrder: lt.idx + 1,
      sentAt: ts,
      readyAt: ts,
      servedAt: new Date(ts.getTime() + 30 * 60000),
      createdAt: ts,
      updatedAt: ts,
    });
    for (const m of lt.mods) {
      await tx.insert(schema.orderItemModifiers).values({
        id: uuid(),
        orderItemId: itemId,
        groupId: m.group.id,
        name: m.name,
        priceDeltaMinor: m.delta,
        quantity: 1,
        createdAt: ts,
      });
    }
  }
  await tx.insert(schema.orderStatusHistory).values([
    {
      id: uuid(),
      orderId: closedOrderId,
      fromStatus: null,
      toStatus: 'open',
      employeeId: employees.waiter.id,
      createdAt: ts,
    },
    {
      id: uuid(),
      orderId: closedOrderId,
      fromStatus: 'open',
      toStatus: 'sent',
      employeeId: employees.waiter.id,
      createdAt: ts,
    },
    {
      id: uuid(),
      orderId: closedOrderId,
      fromStatus: 'sent',
      toStatus: 'in_progress',
      employeeId: employees.cashier.id,
      createdAt: ts,
    },
    {
      id: uuid(),
      orderId: closedOrderId,
      fromStatus: 'in_progress',
      toStatus: 'ready',
      employeeId: employees.cashier.id,
      createdAt: ts,
    },
    {
      id: uuid(),
      orderId: closedOrderId,
      fromStatus: 'ready',
      toStatus: 'served',
      employeeId: employees.waiter.id,
      createdAt: ts,
    },
    {
      id: uuid(),
      orderId: closedOrderId,
      fromStatus: 'served',
      toStatus: 'closed',
      employeeId: employees.cashier.id,
      createdAt: ts,
    },
  ]);

  // ================= Cash session (open) =================
  const cashSessionId = uuid();
  await tx.insert(schema.cashSessions).values({
    id: cashSessionId,
    tenantId,
    locationId,
    employeeId: employees.cashier.id,
    status: 'open',
    openingFloatMinor: rsd(20000),
    currency: 'RSD',
    openedAt: ts,
    note: 'Demo kas — jutarnja smena',
    createdAt: ts,
    updatedAt: ts,
  });
  await tx.insert(schema.cashMovements).values({
    id: uuid(),
    cashSessionId,
    type: 'open_float',
    amountMinor: rsd(20000),
    employeeId: employees.cashier.id,
    createdAt: ts,
  });

  // ================= Payments for Order 2 =================
  const cashAmount = rsd(1000);
  const cardAmount = o2totals.totalMinor - cashAmount;
  const payCashId = uuid();
  const payCardId = uuid();
  await tx.insert(schema.payments).values([
    {
      id: payCashId,
      tenantId,
      locationId,
      orderId: closedOrderId,
      paymentMethodId: payMethods.CASH.id,
      methodType: 'cash',
      status: 'captured',
      amountMinor: cashAmount,
      tipMinor: 0,
      currency: 'RSD',
      employeeId: employees.cashier.id,
      cashSessionId,
      capturedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    },
    {
      id: payCardId,
      tenantId,
      locationId,
      orderId: closedOrderId,
      paymentMethodId: payMethods.CARD.id,
      methodType: 'card',
      status: 'captured',
      amountMinor: cardAmount,
      tipMinor: 0,
      currency: 'RSD',
      reference: 'AUTH-987654',
      employeeId: employees.cashier.id,
      capturedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    },
  ]);
  await tx.insert(schema.paymentAllocations).values([
    {
      id: uuid(),
      paymentId: payCashId,
      orderId: closedOrderId,
      amountMinor: cashAmount,
      createdAt: ts,
    },
    {
      id: uuid(),
      paymentId: payCardId,
      orderId: closedOrderId,
      amountMinor: cardAmount,
      createdAt: ts,
    },
  ]);
  // cash sale movement
  await tx.insert(schema.cashMovements).values({
    id: uuid(),
    cashSessionId,
    type: 'sale',
    amountMinor: cashAmount,
    paymentId: payCashId,
    employeeId: employees.cashier.id,
    createdAt: ts,
  });

  // oslobodi sto
  if (tableSala.length) {
    await tx
      .update(schema.tables)
      .set({ status: 'available', updatedAt: ts })
      .where(eq(schema.tables.id, tableSala[0].id));
  }

  return { openOrders, closedOrderId, order2Total: o2totals.totalMinor };
}

// ---------------------------------------------------------------------------
// Seed — Inventory & Procurement
// ---------------------------------------------------------------------------
async function seedInventory(
  tx: Tx,
  ctx: { tenantId: string; locationId: string; products: Record<string, any> }
) {
  const { tenantId, locationId, products } = ctx;
  const ts = now();

  // --- Units of measure ----------------------------------------------------
  const uomSpecs: Array<{
    code: string;
    name: string;
    abbr: string;
    type: any;
    base: boolean;
    factor?: string;
    baseUnitId?: string;
  }> = [
    { code: 'KG', name: 'Kilogram', abbr: 'kg', type: 'weight', base: true },
    {
      code: 'G',
      name: 'Gram',
      abbr: 'g',
      type: 'weight',
      base: false,
      factor: '0.001',
      baseUnitId: 'KG',
    },
    { code: 'L', name: 'Litar', abbr: 'l', type: 'volume', base: true },
    {
      code: 'ML',
      name: 'Mililitar',
      abbr: 'ml',
      type: 'volume',
      base: false,
      factor: '0.001',
      baseUnitId: 'L',
    },
    { code: 'KOM', name: 'Komad', abbr: 'kom', type: 'count', base: true },
  ];
  const uoms: Record<string, any> = {};
  for (const s of uomSpecs) {
    const existing = await tx
      .select()
      .from(schema.unitsOfMeasure)
      .where(
        and(eq(schema.unitsOfMeasure.tenantId, tenantId), eq(schema.unitsOfMeasure.code, s.code))
      )
      .limit(1);
    if (existing.length) {
      uoms[s.code] = existing[0];
      continue;
    }
    const [row] = await tx
      .insert(schema.unitsOfMeasure)
      .values({
        id: uuid(),
        tenantId,
        code: s.code,
        name: s.name,
        abbreviation: s.abbr,
        type: s.type,
        baseUnitId: s.baseUnitId ? null : null, // resolved after base units exist (see below)
        conversionFactorToBase: s.factor ?? null,
        isBaseUnit: s.base,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      })
      .returning();
    uoms[s.code] = row;
  }
  // Resolve baseUnitId now that base units exist (KG, L, KOM).
  for (const s of uomSpecs.filter((x) => !x.base && x.baseUnitId)) {
    await tx
      .update(schema.unitsOfMeasure)
      .set({ baseUnitId: uoms[s.baseUnitId!].id, updatedAt: ts })
      .where(eq(schema.unitsOfMeasure.id, uoms[s.code].id));
  }

  // --- Warehouse -----------------------------------------------------------
  const warehouse = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.warehouses)
        .where(and(eq(schema.warehouses.tenantId, tenantId), eq(schema.warehouses.code, 'SKL')))
        .limit(1),
    () =>
      tx
        .insert(schema.warehouses)
        .values({
          id: uuid(),
          tenantId,
          locationId,
          code: 'SKL',
          name: 'Skladište',
          type: 'storage',
          address: {},
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );

  // --- Supplier ------------------------------------------------------------
  const supplier = await getOrCreate(
    () =>
      tx
        .select()
        .from(schema.suppliers)
        .where(and(eq(schema.suppliers.tenantId, tenantId), eq(schema.suppliers.code, 'DOB1')))
        .limit(1),
    () =>
      tx
        .insert(schema.suppliers)
        .values({
          id: uuid(),
          tenantId,
          name: 'Demo Dobavljač d.o.o.',
          code: 'DOB1',
          contactName: 'Milan',
          contactEmail: 'nabavka@demo.rs',
          contactPhone: '+381601234567',
          address: {},
          paymentTerms: 'Net 30',
          leadTimeDays: 2,
          isPreferred: true,
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
  );

  // --- Inventory products with opening balances ----------------------------
  // cost je nabavna cena po osnovnoj jedinici u minor (para).
  const invSpecs: Array<{
    sku: string;
    name: string;
    uom: string;
    costMinor: number;
    qty: string;
    cat?: string;
  }> = [
    {
      sku: 'INV-FLOUR',
      name: 'Brašno',
      uom: 'KG',
      costMinor: 9000,
      qty: '50.000000',
      cat: 'Sirovine',
    },
    {
      sku: 'INV-CHEESE',
      name: 'Kačkavalj',
      uom: 'KG',
      costMinor: 120000,
      qty: '15.000000',
      cat: 'Mlečni proizvodi',
    },
    {
      sku: 'INV-MEAT',
      name: 'Mleveno meso',
      uom: 'KG',
      costMinor: 60000,
      qty: '20.000000',
      cat: 'Meso',
    },
    {
      sku: 'INV-COFFEE',
      name: 'Kafa u zrnu',
      uom: 'KG',
      costMinor: 250000,
      qty: '8.000000',
      cat: 'Sirovine',
    },
    {
      sku: 'INV-COKE',
      name: 'Coca-Cola 0.5l',
      uom: 'KOM',
      costMinor: 15000,
      qty: '100.000000',
      cat: 'Pića',
    },
  ];
  const invProducts: Record<string, any> = {};
  for (const s of invSpecs) {
    const product = await getOrCreate(
      () =>
        tx
          .select()
          .from(schema.inventoryProducts)
          .where(
            and(
              eq(schema.inventoryProducts.tenantId, tenantId),
              eq(schema.inventoryProducts.sku, s.sku)
            )
          )
          .limit(1),
      () =>
        tx
          .insert(schema.inventoryProducts)
          .values({
            id: uuid(),
            tenantId,
            productId: null,
            unitOfMeasureId: uoms[s.uom].id,
            name: s.name,
            sku: s.sku,
            category: s.cat,
            purchasePriceMinor: s.costMinor,
            defaultCostMinor: s.costMinor,
            reorderLevel: '5.000000',
            reorderQuantity: '10.000000',
            isPerishable: s.uom !== 'KOM',
            isTracked: true,
            isActive: true,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
    );
    invProducts[s.sku] = product;

    // Opening balance — level row + opening_balance movement (idempotent: only if no movement yet)
    const hasMov = await tx
      .select()
      .from(schema.inventoryMovements)
      .where(
        and(
          eq(schema.inventoryMovements.tenantId, tenantId),
          eq(schema.inventoryMovements.inventoryProductId, product.id),
          eq(schema.inventoryMovements.type, 'opening_balance')
        )
      )
      .limit(1);
    if (!hasMov.length) {
      await tx
        .insert(schema.inventoryLevels)
        .values({
          id: uuid(),
          tenantId,
          warehouseId: warehouse.id,
          inventoryProductId: product.id,
          quantityOnHand: s.qty,
          quantityReserved: '0',
          quantityIncoming: '0',
          averageCostMinor: s.costMinor,
          lastMovementAt: ts,
          createdAt: ts,
          updatedAt: ts,
        })
        .onConflictDoNothing();
      await tx.insert(schema.inventoryMovements).values({
        id: uuid(),
        tenantId,
        inventoryProductId: product.id,
        warehouseId: warehouse.id,
        type: 'opening_balance',
        quantity: s.qty,
        unitCostMinor: s.costMinor,
        referenceType: 'seed',
        employeeId: null,
        note: 'Početno stanje (seed)',
        occurredAt: ts,
        createdAt: ts,
      });
    }
  }

  // --- Recipes (link catalog products to inventory) -------------------------
  const ingredientLinks: Array<{
    productSku: string;
    invSku: string;
    qtyPerUnit: string;
    uom: string;
  }> = [
    { productSku: 'P-MARG', invSku: 'INV-FLOUR', qtyPerUnit: '0.300000', uom: 'KG' },
    { productSku: 'P-MARG', invSku: 'INV-CHEESE', qtyPerUnit: '0.150000', uom: 'KG' },
    { productSku: 'G-CEVAP', invSku: 'INV-MEAT', qtyPerUnit: '0.250000', uom: 'KG' },
    { productSku: 'B-CAPP', invSku: 'INV-COFFEE', qtyPerUnit: '0.010000', uom: 'KG' },
  ];
  for (const link of ingredientLinks) {
    const product = products[link.productSku];
    if (!product) continue;
    await tx
      .insert(schema.productIngredients)
      .values({
        id: uuid(),
        tenantId,
        productId: product.id,
        inventoryProductId: invProducts[link.invSku].id,
        quantityPerUnit: link.qtyPerUnit,
        unitOfMeasureId: uoms[link.uom].id,
        isWasteable: false,
        displayOrder: 1,
        createdAt: ts,
        updatedAt: ts,
      })
      .onConflictDoNothing();
  }

  // --- Draft purchase order (idempotent via externalRef) --------------------
  const existingPO = await tx
    .select()
    .from(schema.purchaseOrders)
    .where(
      and(
        eq(schema.purchaseOrders.tenantId, tenantId),
        eq(schema.purchaseOrders.externalRef, 'SEED-0001')
      )
    )
    .limit(1);
  if (!existingPO.length) {
    const poLines = [
      { inv: 'INV-FLOUR', qty: '25.000000', cost: 9000 },
      { inv: 'INV-CHEESE', qty: '10.000000', cost: 120000 },
    ];
    const subtotal = poLines.reduce((sum, l) => sum + Math.round(Number(l.qty) * l.cost), 0);
    const [po] = await tx
      .insert(schema.purchaseOrders)
      .values({
        id: uuid(),
        tenantId,
        locationId,
        supplierId: supplier.id,
        warehouseId: warehouse.id,
        orderNumber: 1,
        externalRef: 'SEED-0001',
        status: 'draft',
        currency: 'RSD',
        subtotalMinor: subtotal,
        taxMinor: 0,
        shippingMinor: 0,
        totalMinor: subtotal,
        expectedDeliveryDate: new Date(ts.getTime() + 2 * 86400000),
        orderedByEmployeeId: null,
        receivedByEmployeeId: null,
        note: 'Seed narudžbenica',
        metadata: {},
        createdAt: ts,
        updatedAt: ts,
      })
      .returning();
    await tx.insert(schema.purchaseOrderLines).values(
      poLines.map((l, i) => ({
        id: uuid(),
        purchaseOrderId: po.id,
        inventoryProductId: invProducts[l.inv].id,
        lineNumber: i + 1,
        quantity: l.qty,
        receivedQuantity: '0',
        unitCostMinor: l.cost,
        taxRateBps: 0,
        taxMinor: 0,
        lineTotalMinor: Math.round(Number(l.qty) * l.cost),
        createdAt: ts,
        updatedAt: ts,
      }))
    );
  }

  return { warehouse, supplier, invProducts };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  loadDotEnv();

  const databaseUrl =
    process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/ugostiteljski_pos';
  console.log(`[seed] Povezujem se na bazu... (${databaseUrl.split('@')[1] ?? 'local'})`);

  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const db = drizzle(pool, { schema });

  try {
    const summary = await db.transaction(async (tx) => {
      // 1. Plans (tenant-less)
      for (const p of PLANS) {
        await tx
          .insert(schema.plans)
          .values({
            id: uuid(),
            code: p.code,
            name: p.name,
            priceMonthlyCents: p.priceMonthlyCents,
            features: p.features,
            isActive: true,
            createdAt: now(),
            updatedAt: now(),
          })
          .onConflictDoNothing();
      }
      // 2. Permissions (tenant-less)
      for (const perm of PERMISSION_DEFAULTS) {
        await tx
          .insert(schema.permissions)
          .values({
            id: uuid(),
            key: perm.key,
            module: perm.module,
            description: perm.description,
            createdAt: now(),
          })
          .onConflictDoNothing();
      }

      // 2b. Central admin user (Phase 7) — dev-only default credentials, its own
      // identity space (central_admin_users), separate from tenant employees.
      //
      // MFA (Phase 8) is left DISABLED for this seed account so the existing
      // `email + password` dev login flow keeps working out of the box. To
      // exercise the MFA flow locally against this account:
      //   1. POST /central/auth/login with the credentials below (mfaEnabled
      //      is false, so this returns a normal { token, expiresIn } — use it
      //      to call the next steps).
      //   2. POST /central/auth/mfa/setup (Bearer <token>) -> { secret, otpauthUri }.
      //      Feed `secret` into any RFC 6238 TOTP generator (e.g. `otplib`'s
      //      authenticator.generate(secret)` in a node REPL, or scan
      //      `otpauthUri` as a QR code with Google Authenticator/Authy).
      //   3. POST /central/auth/mfa/confirm (Bearer <token>) with { code:
      //      <6-digit code from step 2> } -> flips mfa_enabled to true.
      //   4. Subsequent POST /central/auth/login calls now return
      //      { mfaRequired: true, pendingToken, expiresIn } instead of a
      //      token; exchange it via POST /central/auth/mfa/verify with
      //      { pendingToken, code } to get the real access token.
      const centralAdminPasswordHash = await argon2.hash('CentralAdmin!1234', {
        type: argon2.argon2id,
        memoryCost: 19456,
        timeCost: 2,
        parallelism: 1,
      });
      await tx
        .insert(schema.centralAdminUsers)
        .values({
          id: uuid(),
          email: 'central-admin@ugostiteljski-pos.local',
          passwordHash: centralAdminPasswordHash,
          displayName: 'Central Admin (dev)',
          role: 'super_admin',
          isActive: true,
          mfaEnabled: false,
          mfaSecret: null,
          createdAt: now(),
          updatedAt: now(),
        })
        .onConflictDoNothing();

      // 3. Tenant graph
      const graph = await seedTenantGraph(tx);
      const { tenant, location } = graph;

      // 4. Catalog
      const catalog = await seedCatalog(tx, tenant.id, location.id);

      // 4b. KDS kitchen stations
      const kdsStations = await seedKitchenStations(tx, tenant.id, location.id);

      // 4c. Inventory & Procurement
      const inventory = await seedInventory(tx, {
        tenantId: tenant.id,
        locationId: location.id,
        products: catalog.products,
      });

      // 5. RBAC + subscription + payment methods
      const rbac = await seedRbacAndSubscription(tx, tenant.id, location.id);

      // 6. POS demo data
      const pos = await seedPosDemo(tx, {
        tenantId: tenant.id,
        locationId: location.id,
        products: catalog.products,
        modGroups: catalog.modGroups,
        payMethods: rbac.payMethods,
        employees: rbac.employees,
      });

      return { graph, catalog, kdsStations, rbac, pos, inventory };
    });

    const { graph, catalog, kdsStations, rbac, pos, inventory } = summary;
    console.log('=== Seed uspešan (idempotentno) ===');
    console.log(`Tenant: ${graph.tenant.name} (${graph.tenant.slug})`);
    console.log(`Legal entity: ${graph.created.legalEntity ? 'kreiran' : 'postoji'}`);
    console.log(`Lokacija: ${graph.location.name} (${graph.location.code})`);
    console.log(`Areas: ${graph.created.areas}, Stolovi: ${graph.created.tables}`);
    console.log(
      `Kategorije: ${Object.keys(catalog.cats).length}, Proizvodi: ${Object.keys(catalog.products).length}`
    );
    console.log(`Modifier grupe: ${Object.keys(catalog.modGroups).length}`);
    console.log(
      `KDS stanice: ${Object.keys(kdsStations).length} (${Object.keys(kdsStations).join(', ')})`
    );
    console.log(
      `Uloge: ${Object.keys(rbac.roles).length}, Zaposleni: ${Object.keys(rbac.employees).length}`
    );
    console.log(`Metode plaćanja: ${Object.keys(rbac.payMethods).length}`);
    console.log(`Otvorena narudžba #${pos.openOrders.map((o: any) => o.orderNumber).join(', ')}`);
    console.log(
      `Zatvorena/plaćena narudžba #2, ukupno: ${pos.order2Total} para (${(pos.order2Total / 100).toFixed(2)} RSD)`
    );
    console.log(
      `Inventory: ${Object.keys(inventory.invProducts).length} proizvoda, magacin '${inventory.warehouse.code}', dobavljač '${inventory.supplier.code}'`
    );
    console.log('Draft narudžbenica #1 (SEED-0001) za brašno + kačkavalj');
    console.log('Demo PIN za sve zaposlene: 1234  (pos-web, kds-web)');
    console.log(
      `admin-web prijava: marko@demo.rs / ${DEMO_EMPLOYEE_PASSWORD}  (owner; isto važi za jelena@demo.rs — cashier i nikola@demo.rs — waiter)`
    );
    // admin-web šalje tenantId uz email i lozinku (vidi LoginDto), a čita ga
    // iz NEXT_PUBLIC_DEFAULT_TENANT_ID, koji je u .env.example prazan. Bez
    // ovog ispisa nema načina da se sazna vrednost osim upitom nad bazom.
    console.log(`admin-web NEXT_PUBLIC_DEFAULT_TENANT_ID=${graph.tenant.id}`);
    console.log('Central admin login: central-admin@ugostiteljski-pos.local / CentralAdmin!1234');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[seed] Greška:', err);
  process.exitCode = 1;
});
