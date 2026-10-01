/**
 * Shared UI actions + locators for the POS screens.
 *
 * Locator policy (pw golden rule #1): `getByRole()` everywhere. The POS UI is built
 * from real <button> and <h1>/<h2> elements with visible Serbian labels, so no
 * `getByTestId()` and no CSS/XPath selectors were needed anywhere in this suite —
 * and no `data-testid` attributes were added to application source.
 *
 * IMPORTANT about accessible-name matching: `getByRole({ name })` is a case-insensitive
 * SUBSTRING match by default. That is not what we want for this UI, where several labels
 * are prefixes of others — 'Naplati' is a substring of 'Naplati gotovinom', and 'Nastavi'
 * is a substring of 'Nastavi bez fiskalizacije (supervizor)'. Every whole-label locator
 * below therefore passes `exact: true`; anchored regexes are used only where the label
 * embeds live state (a typed PIN, a pending count, a quantity).
 */
import type { Page } from '@playwright/test';
import { EMPLOYEE_CODE, EMPLOYEE_PIN } from '../fixtures/seed';

/** Taps digits on the on-screen NumericKeypad (the POS has no physical keyboard). */
export async function tapDigits(page: Page, digits: string): Promise<void> {
  for (const digit of digits) {
    await page.getByRole('button', { name: digit, exact: true }).click();
  }
}

/** Full PIN login: select the code field, tap it in, select PIN, tap it in, submit. */
export async function loginAsCashier(
  page: Page,
  code: string = EMPLOYEE_CODE,
  pin: string = EMPLOYEE_PIN
): Promise<void> {
  await page.getByRole('button', { name: /Šifra zaposlenog/ }).click();
  await tapDigits(page, code);
  await page.getByRole('button', { name: /^PIN/ }).click();
  await tapDigits(page, pin);
  await page.getByRole('button', { name: 'Prijava' }).click();
}

/**
 * Login, then pick the free table on the floor plan. Login lands on /tables ("Izbor stola");
 * the orders screen is only reachable through a table.
 */
export async function loginAndOpenTable(page: Page): Promise<void> {
  await loginAsCashier(page);
  await openTable(page);
}

/** Taps the free table on the floor plan (must already be on /tables). */
export async function openTable(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Sto 1, .*Slobodan$/ }).click();
}

/** Opens the quantity modal for a product tile and confirms it. */
export async function addProduct(
  page: Page,
  productName: string,
  quantity?: string
): Promise<void> {
  await page.getByRole('button', { name: new RegExp(productName) }).click();
  const modal = page.getByRole('dialog');
  if (quantity) {
    // The modal renders its own NumericKeypad; scope to it so the digit keys behind
    // the overlay are never the ones clicked.
    for (const digit of quantity) {
      await modal.getByRole('button', { name: digit, exact: true }).click();
    }
  }
  await modal.getByRole('button', { name: /^Dodaj \(/ }).click();
}

/** Taps a 6-digit pairing code into the PairingPage keypad and submits it. */
export async function pairTerminal(page: Page, code: string): Promise<void> {
  await tapDigits(page, code);
  await page.getByRole('button', { name: 'Poveži terminal', exact: true }).click();
}

export const pos = {
  loginHeading: (page: Page) =>
    page.getByRole('heading', { name: 'Ugostiteljski POS', exact: true }),
  pairingHeading: (page: Page) =>
    page.getByRole('heading', { name: 'Povezivanje terminala', exact: true }),
  submitPairing: (page: Page) => page.getByRole('button', { name: 'Poveži terminal', exact: true }),
  /**
   * The order's running bill. `<aside>` maps to the ARIA landmark role `complementary`,
   * so the cart panel is reachable semantically and needs no test id. Rows inside it
   * (`Ukupno` + amount) are adjacent spans with no role of their own, so they are asserted
   * as text against this container rather than located individually.
   */
  cart: (page: Page) => page.getByRole('complementary'),
  tablesHeading: (page: Page) => page.getByRole('heading', { name: 'Izbor stola', exact: true }),
  // The h1 now also carries the selected table's label ("Narudžba Sto 1"), so the whole-label
  // exact match this used to be would never match; anchor on the title instead.
  ordersHeading: (page: Page) => page.getByRole('heading', { name: /^Narudžba( Sto \d+)?$/ }),
  paymentHeading: (page: Page) => page.getByRole('heading', { name: 'Naplata', exact: true }),
  cartHeading: (page: Page) => page.getByRole('heading', { name: 'Račun', exact: true }),

  submitLogin: (page: Page) => page.getByRole('button', { name: 'Prijava', exact: true }),
  sendToKitchen: (page: Page) => page.getByRole('button', { name: /^Pošalji u kuhinju/ }),
  goToPayment: (page: Page) => page.getByRole('button', { name: 'Naplati', exact: true }),
  payCash: (page: Page) => page.getByRole('button', { name: 'Naplati gotovinom', exact: true }),

  continueAfterFiscal: (page: Page) => page.getByRole('button', { name: 'Nastavi', exact: true }),
  retryFiscal: (page: Page) =>
    page.getByRole('button', { name: 'Pokušaj ponovo (fiskalizacija)', exact: true }),
  supervisorOverride: (page: Page) =>
    page.getByRole('button', { name: 'Nastavi bez fiskalizacije (supervizor)', exact: true }),

  /** The one banner rendered with role="alert" on whichever screen is active. */
  errorAlert: (page: Page) => page.getByRole('alert'),
  /** The fiscal outcome banner (role="status"). */
  fiscalBanner: (page: Page) => page.getByRole('status'),
};
