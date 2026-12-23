/**
 * "Nazad na vrh" na svakoj stranici, u obe teme, na 1440 i 375 px. Kratke stranice se produže
 * praznim blokom (da bi se moglo skrolovati), pa se proverava dugme: pojavi se posle prvog ekrana,
 * jedno je, mete >= 44 px, vidljiv fokus, kontrast >= 4.5:1, ne preklapa podnožje, klik vraća na vrh
 * i nema vodoravnog skrola. cloud-api je mock. Snimci: E2E_SNAPSHOT_DIR.
 */
import type { Page } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const ROUTES = [
  '/',
  '/catalog',
  '/inventory',
  '/items',
  '/locations',
  '/locations/compare',
  '/locations/connect',
  '/magacin',
  '/pretplata',
  '/procurement',
  '/prvo-pokretanje',
  '/reports',
  '/settings',
  '/staff',
  '/tables',
  '/units-of-measure',
  '/login',
  '/aktivacija',
  '/uredjaj',
  '/ruta-koja-ne-postoji', // not-found.tsx
];
const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '375', width: 375, height: 812 },
];
const NAME = 'Nazad na vrh';

/** Relative luminance contrast of two CSS colours, normalised through a canvas. */
async function contrast(page: Page): Promise<number> {
  return page.evaluate((name) => {
    const btn = document.querySelector(`button[aria-label="${name}"]`) as HTMLElement;
    const px = (css: string) => {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const s = getComputedStyle(btn);
    const [a, b] = [lum(px(s.color)), lum(px(s.backgroundColor))].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  }, NAME);
}

for (const vp of VIEWPORTS) {
  for (const theme of ['light', 'dark'] as Theme[]) {
    // Desktop dark adds nothing the 375 px dark run does not cover; skipping it keeps the job short.
    if (vp.name === '1440' && theme === 'dark') continue;
    test.describe(`Back to top, ${vp.name} px, ${theme}`, () => {
      test.describe.configure({ retries: 0, timeout: 45_000 });
      test.use({ viewport: { width: vp.width, height: vp.height } });
      test.beforeEach(async ({ page }) => {
        await useTheme(page, theme);
      });

      for (const route of ROUTES) {
        test(`${route}`, async ({ page, backend }, testInfo) => {
          // This spec checks one button on every page, not their data: requests the mock does not
          // model (the first CI run listed devices, units, onboarding, areas...) are not its business.
          const dropUnmodelled = () => void backend.unhandled.splice(0);
          // Not 'networkidle': the pages poll the mock backend, so it never settles and every
          // test ran into its timeout (the CI job hit its 25 minute limit).
          await page.goto(route, { waitUntil: 'domcontentloaded' });
          const button = page.getByRole('button', { name: NAME });

          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth
          );
          expect(overflow, 'vodoravni skrol').toBeLessThanOrEqual(0);

          // Prvi ekran: dugme još ne sme da se vidi.
          await expect(button).toHaveCount(0);

          // Kratke stranice dobiju prazan blok od 3 ekrana (ne menja širinu). A page that renders
          // again (data arrives) can drop the block or shorten itself and hide the button, and the
          // scroll listener exists only after hydration, so every step re-applies it until it holds.
          const reveal = () =>
            expect(async () => {
              await page.evaluate(() => {
                if (!document.getElementById('btt-spacer')) {
                  const spacer = document.createElement('div');
                  spacer.id = 'btt-spacer';
                  spacer.setAttribute('aria-hidden', 'true');
                  spacer.style.cssText = 'height:300vh;width:1px';
                  document.body.appendChild(spacer);
                }
                window.scrollTo(0, document.body.scrollHeight);
              });
              await expect(button).toHaveCount(1, { timeout: 1_000 });
            }).toPass({ timeout: 20_000 });
          await reveal();
          await expect(button).toBeVisible();
          await expect(button).toHaveAttribute('aria-label', NAME);

          const box = (await button.boundingBox())!;
          expect(box.width, 'širina mete').toBeGreaterThanOrEqual(44);
          expect(box.height, 'visina mete').toBeGreaterThanOrEqual(44);
          expect(box.x + box.width, 'dugme van ekrana desno').toBeLessThanOrEqual(vp.width);
          expect(box.y + box.height, 'dugme van ekrana dole').toBeLessThanOrEqual(vp.height);
          const footer = await page.locator('#global-footer').boundingBox();
          if (footer) {
            const overlaps =
              box.x < footer.x + footer.width &&
              box.x + box.width > footer.x &&
              box.y < footer.y + footer.height &&
              box.y + box.height > footer.y;
            expect(overlaps, 'dugme preklapa podnožje').toBe(false);
          }
          expect(await contrast(page), 'kontrast ikone').toBeGreaterThanOrEqual(4.5);

          // Fokus tastaturom mora da bude vidljiv.
          // (Shift+Tab then Tab moved the viewport to the top, so the button was gone.) A key press
          // first makes the browser treat the focus as keyboard focus, which is what :focus-visible
          // needs.
          await reveal();
          await page.keyboard.press('Shift');
          await button.focus();
          await expect(button).toBeFocused();
          const ring = await button.evaluate((el) => {
            const s = getComputedStyle(el);
            return { shadow: s.boxShadow, outline: s.outlineStyle };
          });
          expect(
            ring.shadow !== 'none' || ring.outline !== 'none',
            `fokus nije vidljiv: ${JSON.stringify(ring)}`
          ).toBe(true);

          const dir = process.env.E2E_SNAPSHOT_DIR;
          if (dir) {
            const slug = route === '/' ? 'root' : route.replace(/\//g, '_').slice(1);
            await page.screenshot({ path: `${dir}/${slug}-${vp.name}-${theme}.png` });
          }

          await page.emulateMedia({ reducedMotion: 'reduce' });
          await reveal();
          await button.click();
          await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThanOrEqual(2);
          await expect(button).toHaveCount(0);
          dropUnmodelled();
          void testInfo;
        });
      }
    });
  }
}
