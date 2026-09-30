import type {
  DemoArea,
  DemoCategory,
  DemoEmployee,
  DemoInventory,
  DemoModifierGroup,
  DemoPaymentMethod,
  DemoProduct,
  DemoRole,
  DemoStation,
  DemoTaxProfile,
} from './demo-scenario.types';

const rsd = (dinars: number): number => Math.round(dinars * 100);

export const DEMO_TAX_PROFILES: DemoTaxProfile[] = [
  {
    key: 'VAT20',
    code: 'VAT20',
    name: 'PDV 20%',
    rateBps: 2000,
    rateType: 'standard',
    isDefault: true,
  },
  {
    key: 'VAT10',
    code: 'VAT10',
    name: 'PDV 10%',
    rateBps: 1000,
    rateType: 'reduced',
    isDefault: false,
  },
];

export const DEMO_CATEGORIES: DemoCategory[] = [
  {
    key: 'HOT',
    code: 'HOT',
    name: 'Topli napitci',
    displayOrder: 1,
    color: '#A0522D',
    icon: 'coffee',
  },
  {
    key: 'COLD',
    code: 'COLD',
    name: 'Hladni napitci',
    displayOrder: 2,
    color: '#1E90FF',
    icon: 'glass',
  },
  { key: 'PIZZA', code: 'PIZZA', name: 'Pice', displayOrder: 3, color: '#D2691E', icon: 'pizza' },
  { key: 'GRILL', code: 'GRILL', name: 'Roštilj', displayOrder: 4, color: '#8B0000', icon: 'meat' },
  { key: 'DES', code: 'DES', name: 'Dezerti', displayOrder: 5, color: '#C71585', icon: 'cake' },
];

export const DEMO_MODIFIER_GROUPS: DemoModifierGroup[] = [
  {
    key: 'SIZE',
    code: 'SIZE',
    name: 'Veličina',
    minSelect: 0,
    maxSelect: 1,
    isRequired: false,
    displayOrder: 1,
    modifiers: [
      { key: 'SIZE-S', name: 'Mala', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
      {
        key: 'SIZE-M',
        name: 'Srednja',
        priceDeltaMinor: rsd(100),
        isDefault: false,
        displayOrder: 2,
      },
      {
        key: 'SIZE-L',
        name: 'Velika',
        priceDeltaMinor: rsd(200),
        isDefault: false,
        displayOrder: 3,
      },
    ],
  },
  {
    key: 'MILK',
    code: 'MILK',
    name: 'Mleko',
    minSelect: 1,
    maxSelect: 1,
    isRequired: true,
    displayOrder: 2,
    modifiers: [
      { key: 'MILK-NONE', name: 'Bez mleka', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
      { key: 'MILK-COW', name: 'Kravlje', priceDeltaMinor: 0, isDefault: false, displayOrder: 2 },
      {
        key: 'MILK-OAT',
        name: 'Ovseno',
        priceDeltaMinor: rsd(50),
        isDefault: false,
        displayOrder: 3,
      },
      {
        key: 'MILK-ALM',
        name: 'Bademovo',
        priceDeltaMinor: rsd(80),
        isDefault: false,
        displayOrder: 4,
      },
    ],
  },
  {
    key: 'CRUST',
    code: 'CRUST',
    name: 'Vrsta kore',
    minSelect: 1,
    maxSelect: 1,
    isRequired: true,
    displayOrder: 3,
    modifiers: [
      { key: 'CRUST-CLS', name: 'Klasična', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
      {
        key: 'CRUST-INT',
        name: 'Integralna',
        priceDeltaMinor: rsd(60),
        isDefault: false,
        displayOrder: 2,
      },
    ],
  },
  {
    key: 'EXTRAS',
    code: 'EXTRAS',
    name: 'Dodaci',
    minSelect: 0,
    maxSelect: 3,
    isRequired: false,
    displayOrder: 4,
    modifiers: [
      {
        key: 'EX-CHEESE',
        name: 'Extra kačkavalj',
        priceDeltaMinor: rsd(150),
        isDefault: false,
        displayOrder: 1,
      },
      {
        key: 'EX-MUSH',
        name: 'Pečurke',
        priceDeltaMinor: rsd(100),
        isDefault: false,
        displayOrder: 2,
      },
      {
        key: 'EX-PEPP',
        name: 'Pepperoni',
        priceDeltaMinor: rsd(180),
        isDefault: false,
        displayOrder: 3,
      },
    ],
  },
];

const p = (
  sku: string,
  name: string,
  categoryKey: string,
  dinars: number,
  taxKey: 'VAT20' | 'VAT10',
  kitchenStation: DemoProduct['kitchenStation'],
  preparationMinutes: number,
  allergens: string[],
  tags: string[],
  displayOrder: number,
  modifierGroupKeys: string[] = [],
  variants: DemoProduct['variants'] = []
): DemoProduct => ({
  key: sku,
  sku,
  name,
  categoryKey,
  taxKey,
  basePriceMinor: rsd(dinars),
  kitchenStation,
  preparationMinutes,
  allergens,
  tags,
  displayOrder,
  modifierGroupKeys,
  variants,
});

export const DEMO_PRODUCTS: DemoProduct[] = [
  p('B-ESPR', 'Espresso', 'HOT', 180, 'VAT20', 'Beverages', 2, [], ['coffee'], 1, ['SIZE', 'MILK']),
  p('B-CAPP', 'Kapučino', 'HOT', 250, 'VAT20', 'Beverages', 3, ['milk'], ['coffee'], 2, [
    'SIZE',
    'MILK',
  ]),
  p('B-LATT', 'Latte', 'HOT', 280, 'VAT20', 'Beverages', 3, ['milk'], ['coffee'], 3, [
    'SIZE',
    'MILK',
  ]),
  p(
    'B-COKE',
    'Coca-Cola',
    'COLD',
    220,
    'VAT20',
    'Beverages',
    1,
    [],
    ['soda'],
    4,
    [],
    [
      {
        key: 'B-COKE-033',
        name: '0.33 l',
        sku: 'B-COKE-033',
        priceDeltaMinor: 0,
        isDefault: true,
        displayOrder: 1,
      },
      {
        key: 'B-COKE-050',
        name: '0.5 l',
        sku: 'B-COKE-050',
        priceDeltaMinor: rsd(80),
        isDefault: false,
        displayOrder: 2,
      },
    ]
  ),
  p('B-WATER', 'Mineralna voda', 'COLD', 180, 'VAT10', 'Beverages', 1, [], ['water'], 5),
  p(
    'P-MARG',
    'Pica Margarita',
    'PIZZA',
    850,
    'VAT10',
    'Kitchen',
    20,
    ['gluten', 'milk'],
    ['pizza'],
    6,
    ['CRUST', 'EXTRAS']
  ),
  p(
    'P-CAPR',
    'Pica Kaprićoza',
    'PIZZA',
    980,
    'VAT10',
    'Kitchen',
    22,
    ['gluten', 'milk'],
    ['pizza'],
    7,
    ['CRUST', 'EXTRAS']
  ),
  p('G-CEVAP', 'Ćevapi (10)', 'GRILL', 690, 'VAT10', 'Kitchen', 15, [], ['grill'], 8),
  p('G-PILE', 'Piletina na žaru', 'GRILL', 1150, 'VAT10', 'Kitchen', 25, [], ['grill'], 9),
  p(
    'D-TIRA',
    'Tiramisu',
    'DES',
    320,
    'VAT20',
    'Pastry',
    2,
    ['egg', 'milk', 'gluten'],
    ['dessert'],
    10
  ),
];

export const DEMO_PAYMENT_METHODS: DemoPaymentMethod[] = [
  { key: 'CASH', name: 'Gotovina', type: 'cash', requiresReference: false, displayOrder: 1 },
  { key: 'CARD', name: 'Kartica', type: 'card', requiresReference: true, displayOrder: 2 },
  { key: 'VOUCHER', name: 'Vaučer', type: 'voucher', requiresReference: true, displayOrder: 3 },
];

// Same role set as seed.ts (roleSpecs), including 'QR Gost' so a guest session
// on a demo table resolves to the same role GuestService expects.
// The read keys (catalog.view, venue.view, pos.tables.manage) are the ones
// migration 0032 granted to every role that existed then; the demo writer
// inserts rows directly, after 0032, so it must carry them itself — without
// venue.view the till cannot resolve its location and shows no floor plan.
export const DEMO_ROLES: DemoRole[] = [
  {
    key: 'owner',
    name: 'Owner',
    description: 'Vlasnik — pun pristup',
    isSystem: true,
    permissions: ['catalog.view', 'venue.view'],
  },
  {
    key: 'admin',
    name: 'Admin',
    description: 'Administrator — pun pristup',
    isSystem: true,
    permissions: ['catalog.view', 'venue.view'],
  },
  {
    key: 'cashier',
    name: 'Kasir',
    description: 'Kasir — prodaja i plaćanja',
    isSystem: false,
    permissions: [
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
    ],
  },
  {
    key: 'waiter',
    name: 'Konobar',
    description: 'Konobar — prijem narudžbina',
    isSystem: false,
    permissions: [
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
  },
  {
    key: 'qr_guest',
    name: 'QR Gost',
    isSystem: false,
    description: 'Samostalno naručivanje putem QR koda — bez pristupa tuđim narudžbama',
    // Same set as GuestService's GUEST_PERMISSIONS: menu read, no venue.view.
    permissions: ['orders.create', 'orders.add_item', 'orders.send', 'catalog.view'],
  },
];

// PINs below are placeholders only: the real PIN is generated randomly on each
// tenant create/reset and shown in central admin at that point, not fixed here —
// the salesperson reads it off the screen and types it on the till during the meeting.
export const DEMO_EMPLOYEES: DemoEmployee[] = [
  {
    key: 'owner',
    code: 'EMP001',
    firstName: 'Marko',
    lastName: 'Marković',
    email: 'marko@demo.rs',
    roleKey: 'owner',
    pin: '1234',
    hasPassword: true,
  },
  {
    key: 'cashier',
    code: 'EMP002',
    firstName: 'Jelena',
    lastName: 'Jovanović',
    email: 'jelena@demo.rs',
    roleKey: 'cashier',
    pin: '2345',
    hasPassword: true,
  },
  {
    key: 'waiter',
    code: 'EMP003',
    firstName: 'Nikola',
    lastName: 'Nikolić',
    email: 'nikola@demo.rs',
    roleKey: 'waiter',
    pin: '3456',
    hasPassword: true,
  },
];

export const DEMO_STATIONS: DemoStation[] = [
  {
    key: 'Kitchen',
    code: 'Kitchen',
    name: 'Kuhinja',
    displayOrder: 1,
    settings: { showModifiers: true },
  },
  {
    key: 'Beverages',
    code: 'Beverages',
    name: 'Piće',
    displayOrder: 2,
    settings: { showModifiers: true },
  },
  {
    key: 'Pastry',
    code: 'Pastry',
    name: 'Poslastičarnica',
    displayOrder: 3,
    settings: { showModifiers: false },
  },
];

const grid = (index: number) => ({
  x: 90 + (index % 4) * 170,
  y: 90 + Math.floor(index / 4) * 170,
});
const tablesOf = (areaKey: string, caps: number[]) =>
  caps.map((capacity, i) => ({
    key: `${areaKey}-${i + 1}`,
    number: i + 1,
    capacity,
    position: grid(i),
  }));

export const DEMO_AREAS: DemoArea[] = [
  {
    key: 'SALA',
    code: 'SALA',
    name: 'Sala',
    type: 'dining_room',
    displayOrder: 1,
    tables: tablesOf('SALA', [4, 4, 4, 4, 2, 2, 6, 6]),
  },
  {
    key: 'TERASA',
    code: 'TERASA',
    name: 'Terasa',
    type: 'terrace',
    displayOrder: 2,
    tables: tablesOf('TERASA', [4, 4, 4, 2]),
  },
  {
    key: 'SANK',
    code: 'SANK',
    name: 'Šank',
    type: 'bar',
    displayOrder: 3,
    tables: tablesOf('SANK', [1, 1]),
  },
];

export const DEMO_INVENTORY: DemoInventory = {
  warehouse: { code: 'MAG1', name: 'Glavni magacin' },
  units: [
    { code: 'KOM', name: 'Komad', abbreviation: 'kom', type: 'count' },
    { code: 'KG', name: 'Kilogram', abbreviation: 'kg', type: 'weight' },
    { code: 'L', name: 'Litar', abbreviation: 'l', type: 'volume' },
  ],
  // Exactly three below reorder level (spec §3.2): coffee, milk, cheese.
  items: [
    {
      key: 'INV-KAFA',
      sku: 'INV-KAFA',
      name: 'Kafa u zrnu',
      unitCode: 'KG',
      category: 'Napici',
      reorderLevel: 2,
      onHand: 0.8,
      costMinor: rsd(2400),
    },
    {
      key: 'INV-MLEKO',
      sku: 'INV-MLEKO',
      name: 'Mleko 2,8%',
      unitCode: 'L',
      category: 'Mlečni proizvodi',
      reorderLevel: 10,
      onHand: 4,
      costMinor: rsd(140),
    },
    {
      key: 'INV-KACK',
      sku: 'INV-KACK',
      name: 'Kačkavalj',
      unitCode: 'KG',
      category: 'Mlečni proizvodi',
      reorderLevel: 4,
      onHand: 1.5,
      costMinor: rsd(1100),
    },
    {
      key: 'INV-BRASNO',
      sku: 'INV-BRASNO',
      name: 'Brašno T-500',
      unitCode: 'KG',
      category: 'Suvi proizvodi',
      reorderLevel: 15,
      onHand: 40,
      costMinor: rsd(90),
    },
    {
      key: 'INV-SOS',
      sku: 'INV-SOS',
      name: 'Paradajz sos',
      unitCode: 'KG',
      category: 'Suvi proizvodi',
      reorderLevel: 5,
      onHand: 12,
      costMinor: rsd(320),
    },
    {
      key: 'INV-MESO',
      sku: 'INV-MESO',
      name: 'Mleveno meso',
      unitCode: 'KG',
      category: 'Meso',
      reorderLevel: 6,
      onHand: 14,
      costMinor: rsd(950),
    },
    {
      key: 'INV-PILE',
      sku: 'INV-PILE',
      name: 'Pileći file',
      unitCode: 'KG',
      category: 'Meso',
      reorderLevel: 5,
      onHand: 9,
      costMinor: rsd(780),
    },
    {
      key: 'INV-COKE',
      sku: 'INV-COKE',
      name: 'Coca-Cola 0,33',
      unitCode: 'KOM',
      category: 'Piće',
      reorderLevel: 48,
      onHand: 96,
      costMinor: rsd(85),
    },
  ],
};
