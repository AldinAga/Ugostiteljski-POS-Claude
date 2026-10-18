/**
 * The demo menu: ONE list that both demo paths build from, so they cannot drift.
 *  - seed.ts (`pnpm db:seed`, the tenant with slug `demo`), and
 *  - the sales-demo scenario (modules/demo-tenant/scenario/demo-menu.ts), written into every
 *    `demo-xxxxxxxx` tenant a salesperson creates.
 *
 * It models a typical Belgrade kafana/restoran: breakfast, cold starters, soups, grill, mains,
 * salads, sides, desserts and a drinks list. Prices are mid-range 2026 Belgrade, in whole dinars
 * (callers convert to minor units; money is never a float past that point).
 *
 * Tax follows the convention the original ten items set: food and still water at PDV 10%
 * (reduced), coffee, soft drinks, alcohol and desserts at PDV 20% (standard).
 * Stations are the codes seedKitchenStations creates: Kitchen = Kuhinja, Beverages = Piće,
 * Pastry = Poslastičarnica.
 *
 * `image` is a file in assets/menu-images/ (see CREDITS.md there); menu-images.ts turns it into
 * the stored URL. Display order of the first five categories and ten products is unchanged so
 * databases seeded earlier stay consistent with a fresh seed; everything new is appended.
 */

export type DemoCatalogStation = 'Kitchen' | 'Beverages' | 'Pastry';
export type DemoCatalogTax = 'VAT20' | 'VAT10';

export interface DemoCatalogCategory {
  code: string;
  name: string;
  order: number;
  color: string;
  icon: string;
}

export interface DemoCatalogProduct {
  sku: string;
  name: string;
  cat: string;
  priceDinars: number;
  taxKey: DemoCatalogTax;
  station: DemoCatalogStation;
  prep: number;
  allergens: string[];
  tags: string[];
  order: number;
  image: string;
}

// Icons are limited to the five pos-web/guest-web draw (CategoryIcon falls back to coffee).
export const DEMO_CATALOG_CATEGORIES: DemoCatalogCategory[] = [
  { code: 'HOT', name: 'Topli napitci', order: 1, color: '#A0522D', icon: 'coffee' },
  { code: 'COLD', name: 'Hladni napitci', order: 2, color: '#1E90FF', icon: 'glass' },
  { code: 'PIZZA', name: 'Pice', order: 3, color: '#D2691E', icon: 'pizza' },
  { code: 'GRILL', name: 'Roštilj', order: 4, color: '#8B0000', icon: 'meat' },
  { code: 'DES', name: 'Dezerti', order: 5, color: '#C71585', icon: 'cake' },
  { code: 'BRK', name: 'Doručak', order: 6, color: '#DAA520', icon: 'coffee' },
  { code: 'STR', name: 'Predjela', order: 7, color: '#6B8E23', icon: 'meat' },
  { code: 'SOUP', name: 'Čorbe i supe', order: 8, color: '#CD853F', icon: 'coffee' },
  { code: 'MAIN', name: 'Glavna jela', order: 9, color: '#A0522D', icon: 'meat' },
  { code: 'SALAD', name: 'Salate', order: 10, color: '#2E8B57', icon: 'glass' },
  { code: 'SIDE', name: 'Prilozi', order: 11, color: '#B8860B', icon: 'pizza' },
  { code: 'ALC', name: 'Alkoholna pića', order: 12, color: '#800000', icon: 'glass' },
];

const p = (
  sku: string,
  name: string,
  cat: string,
  priceDinars: number,
  taxKey: DemoCatalogTax,
  station: DemoCatalogStation,
  prep: number,
  allergens: string[],
  tags: string[],
  order: number,
  image: string
): DemoCatalogProduct => ({
  sku,
  name,
  cat,
  priceDinars,
  taxKey,
  station,
  prep,
  allergens,
  tags,
  order,
  image,
});

export const DEMO_CATALOG_PRODUCTS: DemoCatalogProduct[] = [
  // --- The original ten (unchanged data; latte and kaprićoza have new photos) ---
  p('B-ESPR', 'Espresso', 'HOT', 180, 'VAT20', 'Beverages', 2, [], ['coffee'], 1, 'espresso.webp'),
  p(
    'B-CAPP',
    'Kapučino',
    'HOT',
    250,
    'VAT20',
    'Beverages',
    3,
    ['milk'],
    ['coffee'],
    2,
    'kapucino.webp'
  ),
  p('B-LATT', 'Latte', 'HOT', 280, 'VAT20', 'Beverages', 3, ['milk'], ['coffee'], 3, 'latte.webp'),
  p('B-COKE', 'Coca-Cola', 'COLD', 220, 'VAT20', 'Beverages', 1, [], ['soda'], 4, 'coca-cola.webp'),
  p(
    'B-WATER',
    'Mineralna voda',
    'COLD',
    180,
    'VAT10',
    'Beverages',
    1,
    [],
    ['water'],
    5,
    'mineralna-voda.webp'
  ),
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
    'pica-margarita.webp'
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
    'pica-kapricoza.webp'
  ),
  p(
    'G-CEVAP',
    'Ćevapi (10)',
    'GRILL',
    690,
    'VAT10',
    'Kitchen',
    15,
    [],
    ['grill'],
    8,
    'cevapi.webp'
  ),
  p(
    'G-PILE',
    'Piletina na žaru',
    'GRILL',
    1150,
    'VAT10',
    'Kitchen',
    25,
    [],
    ['grill'],
    9,
    'piletina-na-zaru.webp'
  ),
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
    10,
    'tiramisu.webp'
  ),

  // --- Doručak ---
  p(
    'K-OMLET',
    'Omlet sa sirom i šunkom',
    'BRK',
    520,
    'VAT10',
    'Kitchen',
    8,
    ['egg', 'milk'],
    ['breakfast'],
    11,
    'omlet.webp'
  ),
  p(
    'K-PROJA',
    'Proja sa kajmakom i ajvarom',
    'BRK',
    390,
    'VAT10',
    'Kitchen',
    10,
    ['gluten', 'egg', 'milk'],
    ['breakfast'],
    12,
    'proja.webp'
  ),
  // --- Predjela ---
  p(
    'S-MEZE',
    'Srpska meze plata',
    'STR',
    1490,
    'VAT10',
    'Kitchen',
    8,
    ['milk'],
    ['starter'],
    13,
    'meze.webp'
  ),
  // --- Čorbe i supe ---
  p(
    'C-TELECA',
    'Teleća čorba',
    'SOUP',
    390,
    'VAT10',
    'Kitchen',
    5,
    ['celery'],
    ['soup'],
    14,
    'teleca-corba.webp'
  ),
  p(
    'C-PILECA',
    'Pileća supa sa rezancima',
    'SOUP',
    340,
    'VAT10',
    'Kitchen',
    5,
    ['gluten', 'egg', 'celery'],
    ['soup'],
    15,
    'pileca-supa.webp'
  ),
  // --- Roštilj ---
  p(
    'G-PLJES',
    'Pljeskavica',
    'GRILL',
    590,
    'VAT10',
    'Kitchen',
    18,
    [],
    ['grill'],
    16,
    'pljeskavica.webp'
  ),
  p(
    'G-GURM',
    'Gurmanska pljeskavica',
    'GRILL',
    790,
    'VAT10',
    'Kitchen',
    20,
    ['milk'],
    ['grill'],
    17,
    'gurmanska-pljeskavica.webp'
  ),
  p(
    'G-MESANO',
    'Mešano meso',
    'GRILL',
    1390,
    'VAT10',
    'Kitchen',
    25,
    [],
    ['grill'],
    18,
    'mesano-meso.webp'
  ),
  // --- Glavna jela ---
  p('M-SARMA', 'Sarma', 'MAIN', 790, 'VAT10', 'Kitchen', 8, [], ['main'], 19, 'sarma.webp'),
  p(
    'M-PAPRIKE',
    'Punjene paprike',
    'MAIN',
    760,
    'VAT10',
    'Kitchen',
    10,
    ['egg'],
    ['main'],
    20,
    'punjene-paprike.webp'
  ),
  p(
    'M-PASTR',
    'Pastrmka sa žara',
    'MAIN',
    1290,
    'VAT10',
    'Kitchen',
    22,
    ['fish'],
    ['main'],
    21,
    'pastrmka.webp'
  ),
  // --- Salate ---
  p(
    'SL-SOPSKA',
    'Šopska salata',
    'SALAD',
    380,
    'VAT10',
    'Kitchen',
    5,
    ['milk'],
    ['salad'],
    22,
    'sopska-salata.webp'
  ),
  p(
    'SL-SRPSKA',
    'Srpska salata',
    'SALAD',
    340,
    'VAT10',
    'Kitchen',
    5,
    [],
    ['salad'],
    23,
    'srpska-salata.webp'
  ),
  // --- Prilozi ---
  p('SD-FRIES', 'Pomfrit', 'SIDE', 240, 'VAT10', 'Kitchen', 8, [], ['side'], 24, 'pomfrit.webp'),
  p(
    'SD-LEPINJA',
    'Lepinja',
    'SIDE',
    90,
    'VAT10',
    'Kitchen',
    2,
    ['gluten'],
    ['side'],
    25,
    'lepinja.webp'
  ),
  // --- Dezerti ---
  p(
    'D-PALAC',
    'Palačinke sa džemom',
    'DES',
    360,
    'VAT20',
    'Pastry',
    6,
    ['gluten', 'egg', 'milk'],
    ['dessert'],
    26,
    'palacinke.webp'
  ),
  p(
    'D-BAKLAVA',
    'Baklava',
    'DES',
    280,
    'VAT20',
    'Pastry',
    2,
    ['gluten', 'nuts'],
    ['dessert'],
    27,
    'baklava.webp'
  ),
  // --- Pića ---
  p(
    'B-DKAFA',
    'Domaća kafa',
    'HOT',
    190,
    'VAT20',
    'Beverages',
    4,
    [],
    ['coffee'],
    28,
    'domaca-kafa.webp'
  ),
  p(
    'B-FRESH',
    'Ceđena pomorandža',
    'COLD',
    340,
    'VAT20',
    'Beverages',
    3,
    [],
    ['juice'],
    29,
    'cedjena-pomorandza.webp'
  ),
  p(
    'B-LIMUN',
    'Domaća limunada',
    'COLD',
    280,
    'VAT20',
    'Beverages',
    2,
    [],
    ['juice'],
    30,
    'limunada.webp'
  ),
  p(
    'A-PIVO',
    'Točeno pivo 0,4 l',
    'ALC',
    290,
    'VAT20',
    'Beverages',
    1,
    ['gluten'],
    ['beer'],
    31,
    'pivo-tocono.webp'
  ),
  p(
    'A-VINO',
    'Belo vino (čaša)',
    'ALC',
    300,
    'VAT20',
    'Beverages',
    1,
    ['sulphites'],
    ['wine'],
    32,
    'vino-belo.webp'
  ),
  p(
    'A-SLJIVA',
    'Šljivovica 0,03 l',
    'ALC',
    260,
    'VAT20',
    'Beverages',
    1,
    [],
    ['spirit'],
    33,
    'sljivovica.webp'
  ),
];
