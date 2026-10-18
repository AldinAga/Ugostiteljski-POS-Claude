/**
 * Demo menu photos: product SKU -> the URL stored in `products.image_url`.
 *
 * The URL is deliberately ORIGIN-RELATIVE (`/menu/<file>.webp`). pos-web, guest-web and
 * admin-web are three different origins and the stored value has to resolve from whichever
 * one renders it, so each app serves the same files from its own `public/menu/`. The source
 * of truth is `assets/menu-images/` at the repo root; `scripts/sync-menu-images.mjs` copies
 * it into each app before dev/build. Self-hosted on purpose: a restaurant's POS must keep
 * working with the internet down, which a hotlinked stock-photo URL would not.
 *
 * Lives in its own module (not inside seed.ts) because seed.ts runs `main()` on import, which
 * a unit test cannot afford, and because the backfill script needs the same table.
 */

/** The seeded demo tenant is identified by slug AND is_demo, exactly as seed.ts creates it. */
export const DEMO_TENANT_SLUG = 'demo';

export const DEMO_MENU_IMAGES: Readonly<Record<string, string>> = {
  'B-ESPR': '/menu/espresso.webp',
  'B-CAPP': '/menu/kapucino.webp',
  'B-LATT': '/menu/latte.webp',
  'B-COKE': '/menu/coca-cola.webp',
  'B-WATER': '/menu/mineralna-voda.webp',
  'P-MARG': '/menu/pica-margarita.webp',
  'P-CAPR': '/menu/pica-kapricoza.webp',
  'G-CEVAP': '/menu/cevapi.webp',
  'G-PILE': '/menu/piletina-na-zaru.webp',
  'D-TIRA': '/menu/tiramisu.webp',
};
