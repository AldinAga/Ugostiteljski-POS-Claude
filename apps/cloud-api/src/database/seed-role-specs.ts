/**
 * Role definitions the seed script (`seed.ts`) writes for every demo tenant.
 *
 * Pulled out of `seedRbacAndSubscription` into its own module so it can be
 * imported by a test without dragging in `seed.ts`'s side effects (it loads
 * `.env`, opens a `pg.Pool`, and runs `main()` when executed directly). This
 * is data only — the seeding logic that writes it to the database stays in
 * `seed.ts`.
 */
export interface SeedRoleSpec {
  key: string;
  name: string;
  isSystem: boolean;
  perms: string[];
  desc: string;
}

export const roleSpecs: SeedRoleSpec[] = [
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
      'payments.void',
      'cash_shifts.open',
      'cash_shifts.close',
      'cash_shifts.cash_in',
      'work_shifts.clock',
      'roster.view',
      'catalog.view',
      'venue.view',
      'pos.tables.manage',
      // Reprint of a fiscal receipt as a KOPIJA; advance receipts stay with owner/admin.
      'pos.fiscal.copy',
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
