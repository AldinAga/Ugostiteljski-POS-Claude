import { useT } from '@/i18n';

/**
 * App logomark: a rounded badge with a fork/knife glyph plus the wordmark, used as the
 * DEFAULT when a tenant has not uploaded their own logo (admin-web Settings > Organizacija).
 * Every header takes its logo from this one component, so a real tenant `logoUrl` swaps in
 * everywhere at once without touching each screen individually.
 */
export function Logo({
  className,
  wordmark = true,
  logoUrl,
  tenantName,
}: {
  className?: string;
  wordmark?: boolean;
  /** Tenant's own uploaded logo (GuestSession.branding.logoUrl) -- renders in place of the
   *  placeholder mark when present. */
  logoUrl?: string;
  /** Replaces the default "Ugostiteljski POS" wordmark text when the tenant is known. */
  tenantName?: string;
}) {
  const { t } = useT();
  return (
    <span className={`logo${className ? ` ${className}` : ''}`}>
      {logoUrl ? (
        <img
          src={logoUrl}
          width={32}
          height={32}
          decoding="async"
          alt={tenantName ? t('logo.altNamed', { name: tenantName }) : t('logo.alt')}
          className="logo-mark logo-mark-image"
        />
      ) : (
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
      )}
      {wordmark && <span className="logo-wordmark">{tenantName || 'Ugostiteljski POS'}</span>}
    </span>
  );
}
