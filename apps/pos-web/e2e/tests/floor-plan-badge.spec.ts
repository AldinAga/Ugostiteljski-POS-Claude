/**
 * The guest-request badge sits on the TABLE, not on its name.
 *
 * Regression: the table wrapper sized itself to its widest child, so once a table's name was
 * allowed to be wider than the table, the wrapper stretched to the name and the badge (absolute,
 * top/right of the wrapper) jumped to the name's far corner, detached from the table it belongs
 * to. jsdom has no layout, so the unit tier can only assert the DOM structure that prevents this;
 * this test measures the real boxes.
 */
import { test, expect } from '../fixtures/backend';
import { loginAsCashier } from '../support/pos';

const LONG_NAME = 'Veliki sto kod prozora na terasi';
// The badge button is a 48px hit area offset by -16px from the table's top-right corner
// (.floor-table-request in styles/index.css).
const BADGE_OFFSET = 16;

test.describe('floor plan badge geometry', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('a long name does not drag the guest-request badge off the table', async ({
    page,
    backend,
  }) => {
    backend.scenario.tableName = LONG_NAME;
    backend.scenario.openGuestRequest = true;
    // .floor-table-wrap plays a 220ms scale-in; under reduced motion it only fades, so the boxes
    // measured below are final. Set before the page renders, or the first frames still animate.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    await loginAsCashier(page);

    const table = page.getByRole('button', { name: new RegExp(`^${LONG_NAME}, .*Slobodan$`) });
    const badge = page.getByRole('button', { name: /poziva konobara/ });
    const label = page.locator('.floor-table-label', { hasText: LONG_NAME });
    await expect(table).toBeVisible();
    await expect(badge).toBeVisible();

    // Belt and braces next to reduced motion: wait until two consecutive reads of all three
    // boxes agree before asserting on them.
    const read = async () =>
      JSON.stringify([
        await table.boundingBox(),
        await badge.boundingBox(),
        await label.boundingBox(),
      ]);
    let previous = '';
    await expect
      .poll(async () => {
        const now = await read();
        const stable = now === previous;
        previous = now;
        return stable;
      })
      .toBe(true);

    const t = (await table.boundingBox())!;
    const b = (await badge.boundingBox())!;
    const l = (await label.boundingBox())!;
    const plan = (await page.locator('.floor-plan').boundingBox())!;

    // Guard against a vacuous pass: the name really is wider than the table here.
    expect(l.width, 'name is wider than the table').toBeGreaterThan(t.width + 8);

    // The badge is at the TABLE's top-right corner...
    expect(b.x + b.width).toBeCloseTo(t.x + t.width + BADGE_OFFSET, 0);
    expect(b.y).toBeCloseTo(t.y - BADGE_OFFSET, 0);
    // ...which is not where the name's corner is.
    expect(b.x + b.width).toBeLessThan(l.x + l.width);

    // The name stays centred under the table and inside the plan.
    expect(l.x + l.width / 2).toBeCloseTo(t.x + t.width / 2, 0);
    expect(l.x).toBeGreaterThanOrEqual(plan.x);
    expect(l.x + l.width).toBeLessThanOrEqual(plan.x + plan.width);
  });
});
