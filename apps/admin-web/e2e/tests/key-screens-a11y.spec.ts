/**
 * Provera pristupačnosti ključnih ekrana (Pretplata, Popis, Prag storna) u obe teme, 1440 i 375 px.
 * axe nije zavisnost ovog paketa, pa su provere naše: kontrast teksta >= 4,5:1 (krupan 3:1),
 * imena kontrola, jedan h1 i main, nema tabindex > 0, vidljiv fokus u redosledu čitanja, mete >= 44 px
 * i alert za grešku. Ne ponavlja licence-a11y (traka, reduced-motion) ni stock-count/storno-threshold.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test, useTheme, PRODUCTS, type Theme } from '../fixtures/backend';

const NOW = '2030-06-15T10:00:00.000Z';
const MODULES = [
  {
    key: 'kds',
    name: 'Kuhinjski ekran',
    description: null,
    category: null,
    surfaces: [],
    tenantToggleAllowed: true,
    effectiveState: true,
    effectiveReason: null,
    entitlement: { allowed: true, licenceState: 'VALID' },
    centralLock: { locked: false, reason: null, dependency: null },
    localEnabled: true,
    localReason: null,
    dependenciesSatisfied: true,
    activeLocationIds: [],
    lastChangedAt: null,
    lastChangedSource: null,
  },
];

/** Page-wide structure and contrast; returns human-readable problems. */
async function audit(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const px = (css: string) => {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const ctx = c.getContext('2d')!;
      ctx.clearRect(0, 0, 1, 1);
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
    // First opaque background up the tree; null when an image or gradient sits behind the text.
    const backdrop = (el: Element): number[] | null => {
      for (let n: Element | null = el; n; n = n.parentElement) {
        const s = getComputedStyle(n);
        if (s.backgroundImage !== 'none') return null;
        const c = px(s.backgroundColor);
        if (c[3] === 255) return c;
      }
      return [255, 255, 255, 255];
    };

    if (document.querySelectorAll('h1').length !== 1)
      problems.push(`h1 count ${document.querySelectorAll('h1').length}`);
    if (document.querySelectorAll('main').length !== 1)
      problems.push(`main count ${document.querySelectorAll('main').length}`);
    if (document.querySelector('[tabindex]:not([tabindex="0"]):not([tabindex^="-"])'))
      problems.push('tabindex > 0');

    for (const el of Array.from(document.querySelectorAll('input, select, textarea, button'))) {
      if (!visible(el) || (el as HTMLInputElement).type === 'hidden') continue;
      const named =
        el.getAttribute('aria-label')?.trim() ||
        el.getAttribute('aria-labelledby') ||
        (el as HTMLInputElement).labels?.length ||
        (el.tagName === 'BUTTON' && el.textContent?.trim());
      if (!named) problems.push(`unnamed ${el.outerHTML.slice(0, 70)}`);
    }

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const el = t.parentElement;
      if (!el || seen.has(el) || !t.textContent?.trim() || !visible(el)) continue;
      seen.add(el);
      if (el.closest('script, style, noscript, [disabled], [aria-disabled="true"]')) continue;
      const s = getComputedStyle(el);
      const bg = backdrop(el);
      if (!bg) continue;
      const fg = px(s.color);
      const a = fg[3] / 255; // alpha-blend the text over its backdrop
      const blended = [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a)));
      const [hi, lo] = [lum(blended), lum(bg)].sort((x, y) => y - x);
      const ratio = (hi + 0.05) / (lo + 0.05);
      const size = parseFloat(s.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5))
        problems.push(`contrast ${ratio.toFixed(2)} "${t.textContent.trim().slice(0, 30)}"`);
    }
    return problems;
  });
}

async function expectTargets(targets: Locator[]) {
  for (const target of targets) {
    for (const el of await target.all()) {
      const b = (await el.boundingBox())!;
      expect(
        b.height,
        `visina mete ${await el.evaluate((n) => n.outerHTML.slice(0, 60))}`
      ).toBeGreaterThanOrEqual(44);
    }
  }
}

/** Tab through `scope`: each stop that lands inside it shows a ring, in top-to-bottom reading order. */
async function expectFocusOrder(page: Page, scope: Locator, stops: number) {
  await scope.first().scrollIntoViewIfNeeded();
  await page.keyboard.press('Tab');
  let lastY = -1;
  let lastX = -1;
  let checked = 0;
  const trail: string[] = [];
  for (let i = 0; i < 60 && checked < stops; i++) {
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      // A screen with fewer stops than asked for wraps around to its first control; stop there.
      const revisit = el.dataset.focusSeen === '1';
      el.dataset.focusSeen = '1';
      // Fixed or sticky controls move with the scroll, so their page offset says nothing about order.
      let pinned = false;
      for (let n: HTMLElement | null = el; n; n = n.parentElement) {
        if (/fixed|sticky/.test(getComputedStyle(n).position)) pinned = true;
      }
      return {
        revisit,
        pinned,
        what: `${el.tagName} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}"`,
        x: r.left,
        y: r.top + window.scrollY,
        ring: s.boxShadow !== 'none' || s.outlineStyle !== 'none',
      };
    });
    if (info.revisit) break;
    const inside = await scope.evaluateAll((nodes) =>
      nodes.some((n) => n.contains(document.activeElement))
    );
    if (inside) {
      expect(info.ring, 'fokus nije vidljiv').toBe(true);
      trail.push(
        `${info.what} x=${Math.round(info.x)} y=${Math.round(info.y)} pinned=${info.pinned}`
      );
      if (!info.pinned) {
        // Down the page, or further right (a row whose text wrapped, e.g. the licence banner's
        // close button sits top-right while its link wrapped to the line below): both read left to right.
        const ok = info.y >= lastY - 1 || info.x > lastX;
        expect(ok, `redosled fokusa ne prati čitanje:\n${trail.join('\n')}`).toBe(true);
        lastY = info.y;
        lastX = info.x;
      }
      checked++;
    }
    await page.keyboard.press('Tab');
  }
  expect(checked, 'nijedna stavka u opsegu nije dobila fokus').toBeGreaterThan(0);
}

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '375', width: 375, height: 812 },
];

for (const vp of VIEWPORTS) {
  for (const theme of ['light', 'dark'] as Theme[]) {
    test.describe(`ključni ekrani, ${vp.name} px, ${theme}`, () => {
      test.use({ viewport: { width: vp.width, height: vp.height } });
      test.beforeEach(async ({ page }) => {
        await useTheme(page, theme);
      });

      test('Pretplata', async ({ page, backend }) => {
        await page.clock.setFixedTime(NOW);
        backend.modulesAnswer = () => ({ status: 200, body: { data: MODULES } });
        backend.licenceAnswer = () => ({
          status: 200,
          body: {
            state: 'VALID',
            currentPeriodEnd: new Date(Date.parse(NOW) + 7 * 86_400_000).toISOString(),
            graceUntil: null,
            modules: ['kds'],
            limits: { locations: 5 },
            usage: { locations: 1, devices: 1, users: 1 },
          },
        });
        await page.goto('/pretplata');
        await expect(page.getByRole('region', { name: /Licenca|Pretplata/ }).first()).toBeVisible({
          timeout: 60_000,
        });
        expect(await audit(page)).toEqual([]);
        await expectFocusOrder(page, page.locator('main'), 3);
      });

      test('Popis', async ({ page }) => {
        await page.goto('/procurement');
        await page.getByRole('button', { name: 'Popisi' }).click();
        await page.getByLabel('Skladište za popis').selectOption({ label: 'Glavni magacin' });
        await page.getByRole('button', { name: 'Pokreni popis' }).click();
        const count = page.getByLabel(`Izbrojano: ${PRODUCTS.coffee.name}`);
        await expect(count).toBeVisible();
        expect(await audit(page)).toEqual([]);
        await expectTargets([count, page.getByRole('button', { name: 'Nazad na listu' })]);
        await expectFocusOrder(
          page,
          page.getByLabel('Pretraga artikla').locator('xpath=../../..'),
          2
        );
      });

      test('Prag storna', async ({ page }) => {
        await page.goto('/settings');
        const section = page.getByRole('region', { name: 'Prag storna' });
        const input = section.getByLabel('Prag u dinarima (din.)');
        await expect(input).toBeVisible({ timeout: 60_000 });
        await input.scrollIntoViewIfNeeded();
        expect(await audit(page)).toEqual([]);
        await expectTargets([input, section.getByRole('button', { name: 'Sačuvaj prag' })]);

        // Pogrešan unos: alert se pojavi i polje ga navodi u aria-describedby.
        await input.fill('abc');
        await section.getByRole('button', { name: 'Sačuvaj prag' }).click();
        const alert = section.getByRole('alert');
        await expect(alert).toBeVisible();
        await expect(input).toHaveAttribute('aria-invalid', 'true');
        const id = await alert.getAttribute('id');
        expect(await input.getAttribute('aria-describedby')).toContain(id);
        expect(await audit(page)).toEqual([]);
        await expectFocusOrder(page, section, 2);
      });
    });
  }
}
