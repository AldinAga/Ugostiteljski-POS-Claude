/**
 * Guest QR flow at phone size (375x812): scan -> menu -> SR/EN/DE -> options -> cart -> send ->
 * status tracker -> reload, plus the table-scope guard and the dark scheme.
 * cloud-api is replaced by e2e/fixtures/backend.ts, which keeps the rules of the real endpoints.
 */
import type { Locator, Page } from '@playwright/test';
import { MESSAGES, type Lang } from '../../src/i18n/messages';
import { expect, test, TOKENS } from '../fixtures/backend';

const LANGS: Lang[] = ['sr', 'en', 'de'];
const t = (lang: Lang, key: keyof (typeof MESSAGES)['sr']) => MESSAGES[lang][key];

async function scan(page: Page, token: string = TOKENS.table12) {
  await page.goto(`/t/${token}`);
}

async function switchLang(page: Page, lang: Lang) {
  await page
    .locator('.lang-switcher')
    .getByRole('button', { name: t(lang, `lang.${lang}`) })
    .click();
  await expect(page.locator('html')).toHaveAttribute('lang', lang);
}

/**
 * The screen shows `lang` and no sentence of another language. Only whole catalog strings without
 * placeholders are compared; dish names are the restaurant's and exist in one language only.
 */
async function expectOnly(page: Page, lang: Lang, present: Array<keyof (typeof MESSAGES)['sr']>) {
  const body = page.locator('body');
  for (const key of present) await expect(body).toContainText(t(lang, key));
  const text = await body.innerText();
  for (const other of LANGS.filter((l) => l !== lang)) {
    for (const [key, value] of Object.entries(MESSAGES[other])) {
      if (value.includes('{') || value.length < 5) continue;
      if (value === MESSAGES[lang][key as keyof (typeof MESSAGES)['sr']]) continue;
      expect(text, `"${value}" (${other}.${key}) leaked into a ${lang} screen`).not.toContain(
        value
      );
    }
  }
}

const addButton = (page: Page, lang: Lang, name: string) =>
  page.getByRole('button', { name: t(lang, 'menu.add').replace('{name}', name) });

const tracker = (page: Page, lang: Lang) =>
  page.getByRole('region', { name: t(lang, 'orderStatus.title') });
const currentStep = (page: Page, lang: Lang): Locator =>
  tracker(page, lang).locator('[aria-current="step"]');

/** The poll runs on a timer; jump the page clock until the tracker shows the step. */
async function expectStepAfterPoll(page: Page, lang: Lang, label: string) {
  await expect(async () => {
    await page.clock.fastForward(10_000);
    await expect(currentStep(page, lang)).toContainText(label, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

async function noHorizontalScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, 'page scrolls sideways').toBeLessThanOrEqual(clientWidth);
}

test.describe('QR meni na telefonu', () => {
  test('skeniranje QR-a vodi na meni stola; SR, EN i DE bez mešanja jezika', async ({
    page,
    backend,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await scan(page);
    await expect(page).toHaveURL(/\/meni$/);
    await expect(page.locator('.guest-header-table')).toHaveText('Sto 12');
    await expect(page.getByText('Domaća limunada')).toBeVisible();

    for (const lang of LANGS) {
      await switchLang(page, lang);
      await expectOnly(page, lang, []);
      // Category tabs are the restaurant's names; the tablist label and add buttons are UI.
      await expect(page.getByRole('tablist', { name: t(lang, 'menu.categories') })).toBeVisible();
      // First pass adds the lemonade; later passes see its stepper in the current language.
      if (lang === 'sr') await addButton(page, lang, 'Domaća limunada').click();
      else {
        await expect(
          page.getByRole('button', {
            name: t(lang, 'menu.increase').replace('{name}', 'Domaća limunada'),
          })
        ).toBeVisible();
      }
      await page.getByRole('button', { name: new RegExp(t(lang, 'cart.pill')) }).click();
      const dialog = page.getByRole('dialog', { name: t(lang, 'cart.dialog') });
      await expect(dialog).toBeVisible();
      await expectOnly(page, lang, ['cart.title']);
      await expect(dialog.getByPlaceholder(t(lang, 'cart.notePlaceholder'))).toBeVisible();
      await expect(dialog.getByRole('button', { name: /\(\d+\)/ })).toContainText(
        t(lang, 'cart.submit').split(' (')[0]
      );
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
    // The choice survives a reload (localStorage), and the page is still German.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    expect(backend.callsTo('/orders')).toEqual([]);
  });

  test('opcije, korpa, slanje, tracker Primljeno -> U pripremi -> Spremno, reload ga ne gubi', async ({
    page,
    backend,
  }) => {
    await page.clock.install();
    await page.emulateMedia({ colorScheme: 'light' });
    await scan(page);
    await expect(page.getByText('Espresso')).toBeVisible();

    // Espresso has a required size group: the sheet preselects "Mala"; pick Velika + Šlag.
    await addButton(page, 'sr', 'Espresso').click();
    const sheet = page.getByRole('dialog', { name: 'Espresso' });
    await sheet.getByRole('button', { name: /^Velika/ }).click();
    await sheet.getByRole('button', { name: /^Šlag/ }).click();
    await sheet.getByLabel(/Napomena/).fill('bez šećera');
    await sheet.getByRole('button', { name: /^Dodaj ·/ }).click();
    await expect(sheet).toBeHidden();
    await addButton(page, 'sr', 'Domaća limunada').click();

    await page.getByRole('button', { name: /Vaša korpa/ }).click();
    const cart = page.getByRole('dialog', { name: 'Korpa' });
    await expect(cart).toContainText('Velika, Šlag');
    await expect(cart.getByRole('button', { name: /Pošalji narudžbinu \(2\)/ })).toBeVisible();
    await cart.getByRole('button', { name: /Pošalji narudžbinu/ }).click();

    await expect(page).toHaveURL(/\/poslato$/);
    await expect(page.getByRole('heading', { name: 'Poslato u kuhinju!' })).toBeVisible();
    await expect(currentStep(page, 'sr')).toContainText('Primljeno');

    // What the server received: the guest's exact choices, priced the same on both sides.
    const order = backend.mine;
    expect(order.tableId).toBe('table-12');
    expect(order.status).toBe('sent');
    expect(order.lines).toMatchObject([
      {
        productId: 'prod-espresso',
        quantity: 1,
        modifierIds: ['mod-large', 'mod-cream'],
        note: 'bez šećera',
        serverUnitPriceMinor: 28000,
        clientUnitPriceMinor: 28000,
      },
      { productId: 'prod-lemonade', quantity: 1, modifierIds: [], note: null },
    ]);
    expect(backend.serverTotalMinor()).toBe(63000);

    backend.kitchen('preparing');
    await expectStepAfterPoll(page, 'sr', 'U pripremi');

    // Reload mid-order: the same order is tracked again, at the step the kitchen is on.
    await page.reload();
    await expect(page).toHaveURL(/\/poslato$/);
    await expect(currentStep(page, 'sr')).toContainText('U pripremi');

    backend.kitchen('ready');
    await expectStepAfterPoll(page, 'sr', 'Spremno');
    await expect(page.getByText('Spremno je! Konobar je donosi.')).toBeVisible();

    // Language switch on the confirmation screen translates the tracker too.
    await switchLang(page, 'en');
    await expectOnly(page, 'en', ['confirm.title', 'orderStatus.step.ready']);
    await expect(tracker(page, 'en')).toBeVisible();
    await switchLang(page, 'de');
    await expectOnly(page, 'de', ['confirm.title', 'orderStatus.step.ready']);
    await expect(tracker(page, 'de')).toBeVisible();
  });

  test('nepoznat QR kod: iskren ekran greške, bez menija i bez poziva ka katalogu', async ({
    page,
    backend,
  }) => {
    await scan(page, 'qr-token-nobody');
    await expect(page.getByRole('alert')).toHaveText(t('sr', 'redeem.tableUnavailable'));
    await expect(page).toHaveURL(/\/t\/qr-token-nobody$/);
    await expect(page.getByRole('tablist')).toHaveCount(0);
    expect(backend.callsTo('/catalog')).toEqual([]);
    await switchLang(page, 'en');
    await expect(page.getByRole('alert')).toHaveText(t('en', 'redeem.tableUnavailable'));
  });

  test('sto koji vodi konobar: 403 se prikazuje kao greška, korpa ostaje, nema lažne potvrde', async ({
    page,
    backend,
  }) => {
    await scan(page, TOKENS.locked);
    await page.getByRole('tab', { name: 'Hrana' }).click();
    await addButton(page, 'sr', 'Pljeskavica').click();
    await page.getByRole('button', { name: /Vaša korpa/ }).click();
    await page
      .getByRole('dialog', { name: 'Korpa' })
      .getByRole('button', { name: /Pošalji narudžbinu/ })
      .click();

    await expect(page.getByRole('alert')).toContainText(
      'Porudžbinu sada vodi konobar — pozovite konobara'
    );
    await expect(page).toHaveURL(/\/meni$/);
    await expect(page.getByRole('heading', { name: 'Poslato u kuhinju!' })).toHaveCount(0);
    expect(backend.orders.filter((o) => o.tableId === 'table-locked')).toEqual([]);
    expect(backend.callsTo('/items')).toEqual([]);
    // The cart is intact, so the guest can try again or call the waiter.
    await expect(page.getByRole('button', { name: /Vaša korpa/ })).toBeVisible();
    // Other languages never get the Serbian server sentence.
    await page.locator('.cart-sheet-backdrop').click({ position: { x: 5, y: 5 } });
    await page.getByRole('button', { name: 'U redu' }).click();
    await switchLang(page, 'en');
    await page.getByRole('button', { name: /Your cart/ }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /Send order/ })
      .click();
    await expect(page.getByRole('alert')).toHaveText(
      new RegExp(`^${t('en', 'cart.submitFailed')}`)
    );
  });

  test('tuđa porudžbina: 404 na statusu ne daje tracker i briše zapamćenu porudžbinu', async ({
    page,
    backend,
  }) => {
    await scan(page);
    await expect(page.getByText('Espresso')).toBeVisible();
    const token = await page.evaluate(
      () => JSON.parse(sessionStorage.getItem('guest-session')!).state.session.accessToken as string
    );
    // A stale / forged remembered id pointing at the order of another table.
    await page.evaluate(
      ([orderId, accessToken]) =>
        sessionStorage.setItem(
          'guest-last-order',
          JSON.stringify({ orderId, accessToken, at: Date.now() })
        ),
      [backend.foreignOrderId, token]
    );
    await page.reload();

    await expect(page).toHaveURL(/\/poslato$/);
    await expect
      .poll(() => backend.callsTo(`/guest/orders/${backend.foreignOrderId}/status`).length)
      .toBeGreaterThan(0);
    await expect(tracker(page, 'sr')).toHaveCount(0);
    await expect(page.locator('.order-status-step')).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem('guest-last-order'))).toBeNull();
  });

  test('tamna tema (prefers-color-scheme): meni se crta, tamna površina, bez horizontalnog skrola', async ({
    page,
    backend,
  }) => {
    const bg = async () =>
      page.evaluate(() => {
        const [r, g, b] = getComputedStyle(document.body)
          .backgroundColor.match(/\d+(\.\d+)?/g)!
          .map(Number);
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      });

    await page.emulateMedia({ colorScheme: 'light' });
    await scan(page);
    await expect(page.getByText('Domaća limunada')).toBeVisible();
    const light = await bg();
    await noHorizontalScroll(page);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.getByText('Domaća limunada')).toBeVisible();
    await expect(page.getByRole('tablist', { name: t('sr', 'menu.categories') })).toBeVisible();
    expect(await bg()).toBeLessThan(0.2);
    expect(light).toBeGreaterThan(0.8);
    await noHorizontalScroll(page);

    await addButton(page, 'sr', 'Domaća limunada').click();
    await page.getByRole('button', { name: /Vaša korpa/ }).click();
    await expect(page.getByRole('dialog', { name: 'Korpa' })).toBeVisible();
    await noHorizontalScroll(page);
    expect(backend.callsTo('/orders')).toEqual([]);
  });
});
