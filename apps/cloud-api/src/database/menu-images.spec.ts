import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_MENU_IMAGES, DEMO_TENANT_SLUG } from './menu-images';

// apps/cloud-api/src/database -> repo root
const IMAGE_DIR = join(__dirname, '..', '..', '..', '..', 'assets', 'menu-images');
const seedSource = readFileSync(join(__dirname, 'seed.ts'), 'utf8');

/** The SKUs seed.ts gives the demo products, read from its productSpecs literal. */
function seededSkus(): string[] {
  const start = seedSource.indexOf('const productSpecs');
  const end = seedSource.indexOf('const products:', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return [...seedSource.slice(start, end).matchAll(/\bsku:\s*'([^']+)'/g)].map((m) => m[1]);
}

describe('demo menu images', () => {
  const entries = Object.entries(DEMO_MENU_IMAGES);

  it('is not vacuous: ten demo products, each with a photo', () => {
    expect(entries).toHaveLength(10);
    expect(seededSkus()).toHaveLength(10);
  });

  it.each(entries)('%s -> %s points at a file that exists in assets/menu-images', (_sku, url) => {
    // Origin-relative on purpose: the same string has to resolve from pos-web, guest-web
    // and admin-web, so it can carry no host.
    expect(url).toMatch(/^\/menu\/[a-z0-9-]+\.webp$/);
    const file = join(IMAGE_DIR, url.replace(/^\/menu\//, ''));
    expect(existsSync(file)).toBe(true);
    // The POS ships these to tablets over a LAN: a bloated photo is a regression.
    expect(statSync(file).size).toBeLessThan(60 * 1024);
  });

  it('covers every product the seed creates, and invents no SKU the seed lacks', () => {
    expect([...seededSkus()].sort()).toEqual(Object.keys(DEMO_MENU_IMAGES).sort());
  });

  it('has no orphan images and every image is credited', () => {
    const referenced = new Set(entries.map(([, url]) => url.replace(/^\/menu\//, '')));
    const onDisk = readdirSync(IMAGE_DIR).filter((f) => f.endsWith('.webp'));
    expect(onDisk.sort()).toEqual([...referenced].sort());
    const credits = readFileSync(join(IMAGE_DIR, 'CREDITS.md'), 'utf8');
    for (const f of onDisk) expect(credits).toContain(f);
  });

  it('wires the map into the seed insert and the tenant slug through one constant', () => {
    expect(seedSource).toContain('imageUrl: DEMO_MENU_IMAGES[p.sku]');
    expect(seedSource).toContain('DEMO_TENANT_SLUG');
    expect(DEMO_TENANT_SLUG).toBe('demo');
  });
});
