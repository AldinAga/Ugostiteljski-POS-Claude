/**
 * Izveštaji, tab "Dnevno", opseg "Sve lokacije": zbir svih lokacija, delimičan zbir kad neka
 * lokacija padne, i offline baner sa keširanim podacima. Pravi Expo web bundle u Chromium-u; cloud
 * odgovara stand-in iz e2e/fixtures/backend.ts (po lokaciji može da vrati 403, 500 ili prekid mreže).
 *
 * Očekivane vrednosti su ispisane ručno (ne računaju se istim kodom kao aplikacija).
 */
import { expect, test, businessDate, day, type Backend, LOCATIONS } from '../fixtures/backend';
import type { Page } from '@playwright/test';

const [CENTAR, NOVI_BEOGRAD, ZEMUN] = LOCATIONS;

function seed(backend: Backend) {
  backend.series.set(CENTAR.id, [day(0, 10, 45000), day(1, 5, 30000)]);
  backend.series.set(NOVI_BEOGRAD.id, [day(0, 4, 20000), day(1, 6, 50000)]);
  backend.series.set(ZEMUN.id, [day(0, 6, 10000)]);
}

/** "dd.mm.yyyy." the way the list prints a business day. */
function printed(daysAgo: number) {
  const [y, m, d] = businessDate(daysAgo).split('-');
  return `${d}.${m}.${y}.`;
}

async function openReports(page: Page) {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Izveštaji o prodaji' }).click();
  await expect(page.getByText(/^Period: /)).toBeVisible();
}

const exact = (page: Page, text: string) => page.getByText(text, { exact: true });

test.describe('zbirni izveštaj svih lokacija', () => {
  test('sabira sve tri lokacije, poredi ih i prikazuje dane zbirno', async ({ page, backend }) => {
    seed(backend);
    await openReports(page);

    // 10+5+4+6+6 računa, 450+300+200+500+100 din; prosek 1.550,00 / 31 = 50,00.
    await expect(exact(page, '1.550,00 RSD')).toBeVisible();
    await expect(exact(page, '31')).toBeVisible();
    await expect(exact(page, '50,00 RSD')).toBeVisible();

    await expect(exact(page, 'Poređenje lokacija').first()).toBeVisible();
    await expect(exact(page, 'Po danima')).toBeVisible();
    // Najveći promet prvi; učešće u tenant-wide prometu.
    await expect(
      page.getByLabel('Centar: promet 750,00 RSD, 15 računa, učešće 48.4%.')
    ).toBeVisible();
    await expect(
      page.getByLabel('Novi Beograd: promet 700,00 RSD, 10 računa, učešće 45.2%.')
    ).toBeVisible();
    await expect(page.getByLabel('Zemun: promet 100,00 RSD, 6 računa, učešće 6.5%.')).toBeVisible();

    // Po danima: isti dan sabran preko lokacija.
    await expect(page.getByLabel(`${printed(0)}: promet 750,00 RSD, 20 računa.`)).toBeVisible();
    await expect(page.getByLabel(`${printed(1)}: promet 800,00 RSD, 11 računa.`)).toBeVisible();

    // Nijedna lokacija nije preskočena, i nema lažnog "delimičnog" upozorenja.
    for (const loc of LOCATIONS) expect(backend.dailyRequestsFor(loc.id).length).toBeGreaterThan(0);
    await expect(page.getByText(/Delimičan zbir/)).toHaveCount(0);
    expect(backend.unhandled).toEqual([]);
  });
});

test.describe('delimičan izveštaj kad lokacija padne', () => {
  test('403 na jednoj lokaciji: ostale se sabiraju, poruka imenuje onu koja nedostaje', async ({
    page,
    backend,
  }) => {
    seed(backend);
    backend.failures.set(NOVI_BEOGRAD.id, '403');
    await openReports(page);

    await expect(
      page.getByText('Delimičan zbir: nisu učitane lokacije Novi Beograd.')
    ).toBeVisible();
    // Centar + Zemun: 21 račun, 850,00 din.
    await expect(exact(page, '850,00 RSD')).toBeVisible();
    await expect(exact(page, '21')).toBeVisible();
    await expect(page.getByLabel(/^Centar: promet 750,00 RSD, 15 računa/)).toBeVisible();
    await expect(page.getByLabel(/^Zemun: promet 100,00 RSD, 6 računa/)).toBeVisible();
    await expect(page.getByLabel(/^Novi Beograd:/)).toHaveCount(0);
    await expect(page.getByLabel(`${printed(0)}: promet 550,00 RSD, 16 računa.`)).toBeVisible();
    await expect(page.getByLabel(`${printed(1)}: promet 300,00 RSD, 5 računa.`)).toBeVisible();
    expect(backend.unhandled).toEqual([]);
  });

  test('mrežna greška na jednoj lokaciji: ostale se sabiraju', async ({ page, backend }) => {
    seed(backend);
    backend.failures.set(ZEMUN.id, 'network');
    await openReports(page);

    await expect(page.getByText('Delimičan zbir: nisu učitane lokacije Zemun.')).toBeVisible();
    // Centar + Novi Beograd: 25 računa, 1.450,00 din.
    await expect(exact(page, '1.450,00 RSD')).toBeVisible();
    await expect(exact(page, '25')).toBeVisible();
    await expect(page.getByLabel(/^Zemun:/)).toHaveCount(0);
  });

  test('dve lokacije padaju: obe su imenovane, preostala se prikazuje sama', async ({
    page,
    backend,
  }) => {
    seed(backend);
    backend.failures.set(NOVI_BEOGRAD.id, '403');
    backend.failures.set(ZEMUN.id, '500');
    await openReports(page);

    await expect(
      page.getByText('Delimičan zbir: nisu učitane lokacije Novi Beograd, Zemun.')
    ).toBeVisible();
    await expect(exact(page, '750,00 RSD').first()).toBeVisible();
    await expect(exact(page, '15')).toBeVisible();
  });

  test('padnu sve lokacije (500): greška, bez lažnog praznog zbira', async ({ page, backend }) => {
    seed(backend);
    for (const loc of LOCATIONS) backend.failures.set(loc.id, '500');
    await openReports(page);

    await expect(page.getByText('Nije moguće učitati izveštaj za sve lokacije.')).toBeVisible();
    await expect(page.getByText('Ukupan promet')).toHaveCount(0);
    await expect(page.getByText('Nema prodaje u izabranom periodu')).toHaveCount(0);
    await expect(page.getByText(/Delimičan zbir/)).toHaveCount(0);
  });

  test('padnu sve lokacije (mreža): greška, bez lažnog praznog zbira', async ({
    page,
    backend,
  }) => {
    seed(backend);
    for (const loc of LOCATIONS) backend.failures.set(loc.id, 'network');
    await openReports(page);

    await expect(
      page.getByText('Nema internet konekcije i nema sačuvanih podataka.')
    ).toBeVisible();
    await expect(page.getByText('Ukupan promet')).toHaveCount(0);
    await expect(page.getByText('Nema prodaje u izabranom periodu')).toHaveCount(0);
  });
});

test.describe('offline baner sa keširanim podacima', () => {
  test('API padne a keš postoji: "Podaci od HH:MM"; nestaje posle uspešnog osvežavanja', async ({
    page,
    backend,
  }) => {
    seed(backend);
    await openReports(page);

    await expect(exact(page, 'Ažurno')).toBeVisible();
    await expect(exact(page, '1.550,00 RSD')).toBeVisible();
    // Vreme upisano u keš pri prvom uspešnom učitavanju: "Ažurirano: HH:MM:SS".
    const detail = await page.getByText(/^Ažurirano: \d{2}:\d{2}:\d{2}$/).innerText();
    const cachedAt = detail.replace('Ažurirano: ', '').slice(0, 5);

    // Bez signala: period koji nije keširan daje grešku, ne tuđe brojeve.
    backend.down = true;
    await page.getByRole('tab', { name: 'Period: 30 dana' }).click();
    await expect(
      page.getByText('Nema internet konekcije i nema sačuvanih podataka.')
    ).toBeVisible();

    // Povratak na keširani period: stari brojevi uz baner sa vremenom kad su pročitani.
    await page.getByRole('tab', { name: 'Period: 7 dana' }).click();
    await expect(exact(page, `Podaci od ${cachedAt}`)).toBeVisible();
    await expect(exact(page, '1.550,00 RSD')).toBeVisible();
    await expect(exact(page, 'Ažurno')).toHaveCount(0);

    // Veza se vraća; osvežavanje (promena perioda i povratak) skida baner.
    backend.down = false;
    await page.getByRole('tab', { name: 'Period: 30 dana' }).click();
    await expect(exact(page, '1.550,00 RSD')).toBeVisible();
    await page.getByRole('tab', { name: 'Period: 7 dana' }).click();
    await expect(exact(page, 'Ažurno')).toBeVisible();
    await expect(page.getByText(/^Podaci od /)).toHaveCount(0);
    await expect(exact(page, '1.550,00 RSD')).toBeVisible();
  });
});
