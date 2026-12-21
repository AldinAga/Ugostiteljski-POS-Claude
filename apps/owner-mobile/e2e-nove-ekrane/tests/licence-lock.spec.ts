/**
 * Licencna blokada (402 sa kodom licence) u owner web bundle-u, 375x812, svetla i tamna tema.
 * cloud-api je mock (page.route). Bundle bez LicenceLockBanner-a (staging pre deploy-a ove izmene)
 * preskace test sa razlogom, nikad ne prolazi lazno.
 */
import { expect, test } from '@playwright/test';
import { bundleText, DASHBOARD, expectTheme, lowContrast, openApp } from './helpers';

const LOCK_DIR = process.env.SHOTS_DIR ?? 'D:/ClaudeData/owner-licence-lock';
const TITLE = 'Licenca je istekla ili je suspendovana';
const EXPIRED = {
  status: 402,
  body: {
    statusCode: 402,
    message: 'Licenca je istekla ili suspendovana.',
    code: 'subscription_expired',
  },
};

test.beforeEach(async ({ request }) => {
  const js = await bundleText(request);
  test.skip(
    !js.includes(TITLE),
    'bundle na stagingu nema LicenceLockBanner (izmena nije deploy-ovana), nema sta da se proveri'
  );
});

for (const scheme of ['light', 'dark'] as const) {
  test(`402 bez kesa: poruka, kontakt, bez odjave, ${scheme} tema`, async ({ page }) => {
    await openApp(page, scheme, () => EXPIRED);
    await page.goto('/');
    await expect(page.getByText(TITLE)).toHaveCount(1);
    await expect(page.getByText(/Obratite se podršci/).first()).toBeVisible();
    const banner = page.getByRole('alert').filter({ hasText: TITLE });
    await expect(banner).toHaveCount(1);
    expect((await banner.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectTheme(page, scheme);
    expect(await lowContrast(page)).toEqual([]);
    // 402 nije 401: sesija ostaje, ekran za prijavu se ne pojavljuje.
    expect(await page.evaluate(() => localStorage.getItem('pos.auth_tokens'))).not.toBeNull();
    await page.screenshot({ path: `${LOCK_DIR}/lock-no-cache-${scheme}.png` });
  });

  test(`402 posle uspesnog ucitavanja: kes ostaje citljiv sa "Podaci od", ${scheme} tema`, async ({
    page,
  }) => {
    let locked = false;
    await openApp(page, scheme, (path) => {
      if (locked) return EXPIRED;
      if (path === '/owner/dashboard') return { status: 200, body: DASHBOARD };
      return undefined;
    });
    await page.goto('/');
    await expect(page.getByText(/Poslednje ažuriranje/).first()).toBeVisible();
    locked = true;
    await page.reload();
    await expect(page.getByText(TITLE)).toHaveCount(1);
    await expect(page.getByText(/Podaci od|Poslednje ažuriranje/).first()).toBeVisible();
    await expectTheme(page, scheme);
    expect(await lowContrast(page)).toEqual([]);
    await page.screenshot({ path: `${LOCK_DIR}/lock-cached-${scheme}.png` });
  });
}
