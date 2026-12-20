/**
 * Dokaz da zaštita u fixture-u radi: svaki test ovde MORA da padne (test.fail). Ako zaštita
 * prestane da obara test zbog nemockovanog poziva, ovi testovi postaju zeleni "neočekivano
 * prošli" i ceo paket pada. Nijedan zahtev ne ide na pravi server.
 * Stranica je /settings jer je njen /api/backend saobraćaj dokazano presretnut (specifikacija praga
 * storna); /login u CI-u šalje zahteve pravom Next proksiju mimo page.route, pa se ne koristi.
 */
import { test } from '../fixtures/backend';

test.describe('nemockovan poziv obara test', () => {
  test.fail();

  test('/api/backend putanja koju niko ne modeluje', async ({ page }) => {
    await page.goto('/settings');
    await page.evaluate(() => fetch('/api/backend/nije-mockovano').catch(() => null));
  });

  test('/api/ putanja van /api/backend se prekida i obara test', async ({ page }) => {
    await page.goto('/settings');
    await page.evaluate(() => fetch('/api/nesto-drugo').catch(() => null));
  });
});
