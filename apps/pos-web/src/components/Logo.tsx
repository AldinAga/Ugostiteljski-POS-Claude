import { useRestaurantBrand } from '@/hooks/useRestaurantBrand';

/**
 * App logomark. When the restaurant has uploaded a logo (Upravljanje lokalom -> Podešavanja ->
 * Brendiranje), that logo is the mark and the restaurant's name is the wordmark; otherwise a
 * rounded badge with a fork/knife glyph and "Ugostiteljski POS". Every header takes it from here,
 * so one place decides what a till shows as its brand.
 */
export function Logo({ className, wordmark = true }: { className?: string; wordmark?: boolean }) {
  const brand = useRestaurantBrand();
  const classes = `logo${className ? ` ${className}` : ''}`;

  if (brand?.logoSrc) {
    return (
      <span className={classes}>
        <img className="logo-brand" src={brand.logoSrc} alt={wordmark ? '' : brand.name} />
        {wordmark && <span className="logo-wordmark">{brand.name}</span>}
      </span>
    );
  }

  return (
    <span className={classes}>
      <svg className="logo-mark" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="9" fill="var(--color-accent-fill)" />
        <path
          d="M11 8v6a2 2 0 0 0 2 2v8M11 8v4M13 8v4"
          stroke="var(--color-on-accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
          fill="none"
        />
        <path
          d="M21 8c-1.4 0-2.3 1.7-2.3 4.2 0 1.9 1 2.9 1.8 3.3V24"
          stroke="var(--color-on-accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
      {wordmark && <span className="logo-wordmark">{brand?.name ?? 'Ugostiteljski POS'}</span>}
    </span>
  );
}
