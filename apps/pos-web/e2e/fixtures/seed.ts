/**
 * Fixed test data used by the intercepted backend. Shapes mirror the REAL contracts —
 * see the field-by-field provenance notes in fixtures/backend.ts.
 *
 * All money is in INTEGER MINOR units, matching the whole codebase. RSD formatting is
 * deterministic (@platform/money has its own currency registry, it does not use Intl),
 * so tests can assert on exact strings: 12000 -> "120,00 din.", 24000 -> "240,00 din.".
 */
import { E2E_TENANT_ID } from './endpoints';

export const TENANT_ID = E2E_TENANT_ID;
export const LOCATION_ID = '22222222-2222-4222-8222-222222222222';
export const EMPLOYEE_ID = '33333333-3333-4333-8333-333333333333';

/** What GET /auth/me reports. After a page reload the till knows the cashier only by this name. */
export const EMPLOYEE_FIRST_NAME = 'Marko';
export const EMPLOYEE_LAST_NAME = 'Marković';
export const EMPLOYEE_FULL_NAME = `${EMPLOYEE_FIRST_NAME} ${EMPLOYEE_LAST_NAME}`;

/** Credentials the LoginPage keypad taps in. Test-only values, not real secrets. */
export const EMPLOYEE_CODE = '1001';
export const EMPLOYEE_PIN = '1234';

/**
 * The floor plan the till shows right after login (TablesPage). One area with one free table —
 * enough for every flow, which just needs "a table to open an order on".
 * Contract: apps/pos-web/src/stores/tables.ts::Area / VenueTable.
 */
export const AREA_HALL = {
  id: '44444444-4444-4444-8444-444444444301',
  locationId: LOCATION_ID,
  name: 'Sala',
  code: 'SALA',
  displayOrder: 1,
  isActive: true,
};

export const TABLE_ONE = {
  id: '44444444-4444-4444-8444-444444444311',
  areaId: AREA_HALL.id,
  number: 1,
  name: null,
  capacity: 4,
  status: 'available',
  position: { x: 1, y: 1 },
  isActive: true,
};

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

/**
 * Site Gateway device pairing. Every gateway route sits behind the default-deny device-auth hook
 * in apps/site-gateway/src/core/device-auth.ts, so a terminal that holds no credential 401s on
 * every order/print/fiscal call. Test-only values, not real secrets.
 *
 * The real credential is 32 random bytes hex-encoded (generateDeviceCredential), so the fake is
 * the same shape — 64 hex chars — to keep any length assumption honest.
 */
export const DEVICE_ID = 'dev-99999999abcdef01';
export const DEVICE_CREDENTIAL = 'b'.repeat(64);
export const SITE_ID = 'site-e2e';

/** The 6-digit pairing code the pairing screen taps in (gateway schema: `^[0-9]{6}$`). */
export const PAIRING_CODE = '480215';
