import { useEffect, useState } from 'react';
import { apiClient } from '@/api/client';
import { useAuthStore } from '@/stores';
import { servedByGateway } from '@/utils/gatewayMode';

/** Where the till lives on the gateway origin (the gateway serves this bundle at /kasa/). */
const TILL_PATH = '/kasa/';

/**
 * The cloud only stores private-LAN http(s) origins, but the browser is sent to whatever arrives
 * here, so the client refuses anything else too instead of trusting the response. Returns the
 * address of the till on the gateway, or null when there is nothing safe to show.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper, imported by tests and sibling modules
export function gatewayTillUrl(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return `${url.protocol}//${url.host}${TILL_PATH}`;
  } catch {
    return null;
  }
}

/** Pure view, what the tests render. Not dismissible: it stays until the till has moved. */
export function MigrationBannerView({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <div className="migration-banner" role="status">
      <p className="migration-banner-text">
        Ovaj ekran se seli na gateway. Otvorite{' '}
        <a className="migration-banner-link" href={url}>
          {url}
        </a>
        ; kasa će tamo zatražiti odobrenje, a vi je odobrite u Upravljanju lokalom → Povezivanje
        restorana.
      </p>
      <p className="migration-banner-text">
        Zaposleni se ubuduće prijavljuju samo PIN-om; PIN postavite u Upravljanju lokalom.
      </p>
    </div>
  );
}

/**
 * Shown only on the legacy, cloud-served build, to a signed-in cashier, and only when the
 * restaurant's gateway has reported an address. A failed lookup shows nothing: the banner is a
 * pointer to where the till moved, and a guessed address would send staff to the wrong place.
 */
export function MigrationBanner() {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const [url, setUrl] = useState<string | null>(null);
  const legacyBuild = !servedByGateway();

  useEffect(() => {
    if (!legacyBuild || !isAuthenticated) {
      setUrl(null);
      return;
    }
    let alive = true;
    apiClient
      .get<{ url: string | null }>('/onboarding/gateway-address')
      .then((res) => alive && setUrl(gatewayTillUrl(res?.url)))
      .catch(() => alive && setUrl(null));
    return () => {
      alive = false;
    };
  }, [legacyBuild, isAuthenticated]);

  if (!legacyBuild || !isAuthenticated) return null;
  return <MigrationBannerView url={url} />;
}
