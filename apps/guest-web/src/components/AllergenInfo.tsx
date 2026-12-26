import type { Product } from '@/stores/catalog';
import { useT } from '@/i18n';
import { allergenKey, isDeclared, knownCodes } from '@/utils/allergens';

function WarnIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      aria-hidden="true"
    >
      <path d="M12 3l10 18H2L12 3zM12 10v5M12 18v.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function UnknownIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 015 .5c0 1.5-2.5 2-2.5 3.5M12 17v.5" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Allergen block for a dish. Every state is plain text (icons are decoration), and an
 * undeclared dish is "unknown" -- an empty list is never read as "contains none".
 */
export function AllergenInfo({ product, detail = false }: { product: Product; detail?: boolean }) {
  const { t } = useT();
  const cls = `allergen-info${detail ? ' allergen-info--detail' : ''}`;

  if (!isDeclared(product)) {
    return (
      <p className={`${cls} allergen-info--unknown`}>
        <UnknownIcon /> <span>{t('allergen.unknown')}</span>
      </p>
    );
  }

  const contains = knownCodes(product.allergens);
  const traces = knownCodes(product.allergenTraces);
  const names = (codes: ReturnType<typeof knownCodes>) =>
    codes.map((c) => t(allergenKey(c))).join(', ');

  // Declared with nothing listed: one sentence about the dish, attributed to the restaurant.
  if (contains.length === 0 && traces.length === 0) {
    return <p className={cls}>{t('allergen.noneDeclared')}</p>;
  }

  return (
    <div className={cls}>
      {contains.length > 0 && (
        <p>
          <WarnIcon /> <strong>{t('allergen.contains')}:</strong> {names(contains)}
        </p>
      )}
      {traces.length > 0 && (
        <p>
          <WarnIcon /> <strong>{t('allergen.traces')}:</strong> {names(traces)}
        </p>
      )}
    </div>
  );
}
