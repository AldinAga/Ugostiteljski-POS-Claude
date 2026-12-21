import type { Lang, MessageKey } from '@/i18n';
import type { Product } from '@/stores/catalog';

/**
 * The 14 EU allergen codes. Kept locally in guest-web for now; the shared copy belongs in
 * packages/contracts (spec PR 1) and this list should be replaced by it once that lands.
 */
export const ALLERGEN_CODES = [
  'gluten',
  'crustaceans',
  'eggs',
  'fish',
  'peanuts',
  'soy',
  'milk',
  'tree_nuts',
  'celery',
  'mustard',
  'sesame',
  'sulphites',
  'lupin',
  'molluscs',
] as const;

export type AllergenCode = (typeof ALLERGEN_CODES)[number];

export const allergenKey = (code: AllergenCode): MessageKey => `allergen.${code}` as MessageKey;

const isCode = (c: string): c is AllergenCode => (ALLERGEN_CODES as readonly string[]).includes(c);

/** Unknown codes from the server (legacy free text) are dropped: we never print raw text as a claim. */
export const knownCodes = (codes: string[] | undefined): AllergenCode[] =>
  (codes ?? []).filter(isCode);

/** Description in the guest's language, else the legacy single description, else nothing. */
export function pickDescription(product: Product, lang: Lang): string | null {
  return product.descriptions?.[lang]?.trim() || product.description?.trim() || null;
}

/** Declared means the owner explicitly confirmed; a missing flag is "unknown", never "none". */
export const isDeclared = (product: Product): boolean => product.allergensDeclared === true;

/**
 * Whether the allergen filter hides a dish. Undeclared dishes are never hidden: hiding them
 * would claim they are safe or absent; they keep their "unknown" label instead.
 * Traces count as a match too, the safer reading for someone avoiding an allergen.
 */
export function hiddenByAllergenFilter(product: Product, selected: AllergenCode[]): boolean {
  if (selected.length === 0 || !isDeclared(product)) return false;
  const present = new Set([
    ...knownCodes(product.allergens),
    ...knownCodes(product.allergenTraces),
  ]);
  return selected.some((c) => present.has(c));
}
