import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_CATALOG_CATEGORIES, DEMO_CATALOG_PRODUCTS } from './demo-catalog';
import { DEMO_MENU_IMAGES, DEMO_TENANT_SLUG } from './menu-images';
import { DEMO_CATEGORIES, DEMO_PRODUCTS } from '../modules/demo-tenant/scenario/demo-menu';

// apps/cloud-api/src/database -> repo root
const IMAGE_DIR = join(__dirname, '..', '..', '..', '..', 'assets', 'menu-images');
const seedSource = readFileSync(join(__dirname, 'seed.ts'), 'utf8');
const credits = readFileSync(join(IMAGE_DIR, 'CREDITS.md'), 'utf8');

/** CREDITS.md table rows keyed by file name: | file | product | photographer | licence | url | */
function creditRows(): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of credits.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells[0]?.endsWith('.webp')) rows.set(cells[0], cells);
  }
  return rows;
}

describe('demo menu images', () => {
  const entries = Object.entries(DEMO_MENU_IMAGES);

  it('is not vacuous: about thirty products, each mapped to a photo', () => {
    expect(DEMO_CATALOG_PRODUCTS.length).toBeGreaterThanOrEqual(30);
    expect(entries).toHaveLength(DEMO_CATALOG_PRODUCTS.length);
    expect(creditRows().size).toBeGreaterThanOrEqual(30);
  });

  it('has unique SKUs and display orders, and only references categories that exist', () => {
    const skus = DEMO_CATALOG_PRODUCTS.map((p) => p.sku);
    expect(new Set(skus).size).toBe(skus.length);
    const orders = DEMO_CATALOG_PRODUCTS.map((p) => p.order);
    expect(new Set(orders).size).toBe(orders.length);
    const cats = new Set(DEMO_CATALOG_CATEGORIES.map((c) => c.code));
    expect(cats.size).toBe(DEMO_CATALOG_CATEGORIES.length);
    for (const p of DEMO_CATALOG_PRODUCTS) {
      expect(cats.has(p.cat)).toBe(true);
      expect(Number.isInteger(p.priceDinars) && p.priceDinars > 0).toBe(true);
    }
    // Every category is used, so no empty tab shows up on the till.
    for (const c of cats) expect(DEMO_CATALOG_PRODUCTS.some((p) => p.cat === c)).toBe(true);
  });

  it.each(DEMO_CATALOG_PRODUCTS.map((p) => [p.sku, p.name, p.image]))(
    '%s (%s): %s exists in assets/menu-images and is credited',
    (sku, name, image) => {
      const url = DEMO_MENU_IMAGES[sku];
      // Origin-relative on purpose: the same string has to resolve from pos-web, guest-web
      // and admin-web, so it can carry no host.
      expect(url).toBe(`/menu/${image}`);
      expect(url).toMatch(/^\/menu\/[a-z0-9-]+\.webp$/);
      const file = join(IMAGE_DIR, image);
      expect(existsSync(file)).toBe(true);
      // The POS ships these to tablets over a LAN: a bloated photo is a regression.
      expect(statSync(file).size).toBeLessThan(60 * 1024);

      // The credit row names the file, the product, a photographer, a licence and a source page.
      const row = creditRows().get(image);
      expect(row).toBeDefined();
      const [, product, photographer, licence, source] = row!;
      expect(product).toBe(name);
      expect(photographer.length).toBeGreaterThan(1);
      expect(licence).toMatch(/^(Unsplash|Pexels) License$/);
      expect(source).toMatch(/^https:\/\/(unsplash\.com|www\.pexels\.com)\//);
    }
  );

  it('has no orphan images and no credit row without an image', () => {
    const referenced = new Set(DEMO_CATALOG_PRODUCTS.map((p) => p.image));
    const onDisk = readdirSync(IMAGE_DIR).filter((f) => f.endsWith('.webp'));
    expect(onDisk.sort()).toEqual([...referenced].sort());
    expect([...creditRows().keys()].sort()).toEqual([...referenced].sort());
  });

  it('gives the sales-demo menu the same products, prices and photos as the seed', () => {
    expect(DEMO_PRODUCTS.map((p) => p.sku)).toEqual(DEMO_CATALOG_PRODUCTS.map((p) => p.sku));
    for (const p of DEMO_PRODUCTS) {
      expect(p.imageUrl).toBe(DEMO_MENU_IMAGES[p.sku]);
      expect(p.imageUrl).not.toBeNull();
    }
    expect(DEMO_CATEGORIES.map((c) => c.code)).toEqual(DEMO_CATALOG_CATEGORIES.map((c) => c.code));
    for (const p of DEMO_PRODUCTS) {
      expect(DEMO_CATEGORIES.some((c) => c.key === p.categoryKey)).toBe(true);
    }
  });

  it('wires the catalog, the image map and the tenant slug into the seed', () => {
    expect(seedSource).toContain('DEMO_CATALOG_PRODUCTS');
    expect(seedSource).toContain('imageUrl: DEMO_MENU_IMAGES[p.sku]');
    expect(seedSource).toContain('DEMO_TENANT_SLUG');
    expect(DEMO_TENANT_SLUG).toBe('demo');
  });

  it.each([
    ['HOT', 'Topli napici'],
    ['COLD', 'Hladni napici'],
  ])('uses the Serbian category name for %s in both demo menus', (code, name) => {
    expect(DEMO_CATALOG_CATEGORIES.find((category) => category.code === code)?.name).toBe(name);
    expect(DEMO_CATEGORIES.find((category) => category.code === code)?.name).toBe(name);
  });
});
