/**
 * Fixed test data used by the intercepted backend. Shapes mirror the REAL contracts —
 * see the field-by-field provenance notes in fixtures/backend.ts.
 *
 * All money is in INTEGER MINOR units, matching the whole codebase. RSD formatting is
 * deterministic (packages/money has its own currency registry, it does not use Intl),
 * so tests can assert on exact strings: 12000 -> "120,00 din.", 24000 -> "240,00 din.".
 */
import { E2E_TENANT_ID } from './endpoints';

export const TENANT_ID = E2E_TENANT_ID;
export const LOCATION_ID = '22222222-2222-4222-8222-222222222222';
export const EMPLOYEE_ID = '33333333-3333-4333-8333-333333333333';

/** Credentials the LoginPage keypad taps in. Test-only values, not real secrets. */
export const EMPLOYEE_CODE = '1001';
export const EMPLOYEE_PIN = '1234';

export const CATEGORY_DRINKS = {
  id: '44444444-4444-4444-8444-444444444401',
  name: 'Pića',
  displayOrder: 1,
  color: null,
  icon: null,
  isActive: true,
};

export const CATEGORY_FOOD = {
  id: '44444444-4444-4444-8444-444444444402',
  name: 'Hrana',
  displayOrder: 2,
  color: null,
  icon: null,
  isActive: true,
};

export const CATEGORIES = [CATEGORY_DRINKS, CATEGORY_FOOD];

export const PRODUCT_ESPRESSO = {
  id: '55555555-5555-4555-8555-555555555501',
  categoryId: CATEGORY_DRINKS.id,
  name: 'Espreso',
  basePriceMinor: 12000, // 120,00 din.
  currency: 'RSD',
  isActive: true,
  displayOrder: 1,
};

export const PRODUCT_RAKIJA = {
  id: '55555555-5555-4555-8555-555555555502',
  categoryId: CATEGORY_DRINKS.id,
  name: 'Šljivovica',
  basePriceMinor: 24000, // 240,00 din.
  currency: 'RSD',
  isActive: true,
  displayOrder: 2,
};

export const PRODUCT_PLJESKAVICA = {
  id: '55555555-5555-4555-8555-555555555503',
  categoryId: CATEGORY_FOOD.id,
  name: 'Pljeskavica',
  basePriceMinor: 48000, // 480,00 din.
  currency: 'RSD',
  isActive: true,
  displayOrder: 1,
};

export const PRODUCTS = [PRODUCT_ESPRESSO, PRODUCT_RAKIJA, PRODUCT_PLJESKAVICA];

export const PRINTER_ID = '66666666-6666-4666-8666-666666666666';
