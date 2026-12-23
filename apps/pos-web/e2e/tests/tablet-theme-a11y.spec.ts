/**
 * Tablet layout x both themes: 768x1024 (portrait) and 1024x768 (landscape).
 *
 * Checks what a unit test cannot see: real layout. No page overflows sideways, every control on the
 * orders screen is at least 44px in both directions (the touch minimum), and "Nazad na vrh" shows
 * up once the article list scrolls past its first screen, lands inside the viewport, does not sit on
 * "Naplati" or "Pošalji u kuhinju", and takes the list back to the top.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/backend';
import { loginAndOpenTable, pos } from '../support/pos';

const VIEWPORTS = [
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
];
const THEMES = ['light', 'dark'] as const;

async function openOrders(page: Page, theme: 'light' | 'dark') {
  await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
  await page.goto('/login');
  await loginAndOpenTable(page);
  await expect(pos.ordersHeading(page)).toBeVisible();
  await expect(page.locator('html')).toHaveClass(new RegExp(theme));
}

/** The element that scrolls the article list: the catalog on a wide till, the whole body when stacked. */
async function makeListScroll(page: Page) {
  await page.evaluate(() => {
    const filler = document.createElement('div');
    filler.style.height = '4000px';
    document.querySelector('.pos-catalog')?.appendChild(filler);
  });
}

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    test.describe(`${viewport.width}x${viewport.height}, ${theme} theme`, () => {
      test.use({ viewport });

      test('no horizontal overflow and every control meets the 44px touch minimum', async ({
        page,
      }) => {
        await openOrders(page, theme);
        const report = await page.evaluate(() => {
          const small: string[] = [];
          for (const el of document.querySelectorAll<HTMLElement>('button, a[href], input')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.width < 44 || r.height < 44) {
              small.push(
                `${el.tagName.toLowerCase()}.${el.className} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`
              );
            }
          }
          return {
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            small,
          };
        });
        expect(report.overflowX, 'page is wider than the viewport').toBeLessThanOrEqual(0);
        // The "Developed by" link in the footer is a deliberately discreet text link, not a till control.
        expect(report.small.filter((s) => !s.includes('app-footer-link'))).toEqual([]);
      });

      test('"Nazad na vrh" appears after the first screen and stays clear of the cart actions', async ({
        page,
      }) => {
        await openOrders(page, theme);
        await makeListScroll(page);
        const toTop = page.getByRole('button', { name: 'Nazad na vrh' });
        await expect(toTop).toHaveCount(0);

        // Scroll whichever container scrolls at this width.
        await page.evaluate(() => {
          for (const el of [
            document.querySelector<HTMLElement>('.pos-catalog'),
            document.querySelector<HTMLElement>('.pos-body'),
          ]) {
            if (el && el.scrollHeight > el.clientHeight)
              el.scrollTo({ top: el.clientHeight + 200 });
          }
        });
        await expect(toTop).toBeVisible();

        const box = await toTop.boundingBox();
        expect(box).not.toBeNull();
        if (!box) return;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);

        for (const action of [pos.goToPayment(page), pos.sendToKitchen(page)]) {
          const other = await action.boundingBox();
          if (!other) continue;
          const overlaps =
            box.x < other.x + other.width &&
            box.x + box.width > other.x &&
            box.y < other.y + other.height &&
            box.y + box.height > other.y;
          expect(overlaps, 'the button must not cover a cart action').toBe(false);
        }

        await toTop.click();
        // Smooth scrolling takes a moment; poll until both containers are back at the top.
        await expect
          .poll(() =>
            page.evaluate(() =>
              ['.pos-catalog', '.pos-body'].map(
                (s) => document.querySelector<HTMLElement>(s)?.scrollTop ?? 0
              )
            )
          )
          .toEqual([0, 0]);
        await expect(toTop).toHaveCount(0);
      });
    });
  }
}
