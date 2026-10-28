import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';
import { servedByGateway } from '@/utils/gatewayMode';
import styles from './MigrationBanner.module.css';

/** Where the kitchen screen lives on the gateway origin (the gateway serves this bundle there). */
const KITCHEN_PATH = '/kuhinja/';

/**
 * The cloud only stores private-LAN http(s) origins, but the browser is sent to whatever arrives
 * here, so the client refuses anything else too instead of trusting the response. Returns the
 * address of the kitchen screen on the gateway, or null when there is nothing safe to show.
 */
export function gatewayKitchenUrl(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return `${url.protocol}//${url.host}${KITCHEN_PATH}`;
  } catch {
    return null;
  }
}

/** Pure view, what the tests render. Not dismissible: it stays until the screen has moved. */
export function MigrationBannerView({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <div className={styles.banner} role="status">
      <p className={styles.text}>
        Ovaj ekran se seli na gateway. Otvorite{' '}
        <a className={styles.link} href={url}>
          {url}
        </a>
        ; ekran će tamo zatražiti odobrenje, a vi ga odobrite u Upravljanju lokalom → Povezivanje
        restorana.
      </p>
    </div>
  );
}

/**
 * Shown only on the legacy, cloud-served build, to a signed-in screen, and only when the
 * restaurant's gateway has reported an address. A failed lookup shows nothing: the banner points
 * at where the screen moved, and a guessed address would send staff to the wrong place.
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
    api
      .get<{ url: string | null }>('/onboarding/gateway-address')
      .then((res) => alive && setUrl(gatewayKitchenUrl(res?.url)))
      .catch(() => alive && setUrl(null));
    return () => {
      alive = false;
    };
  }, [legacyBuild, isAuthenticated]);

  if (!legacyBuild || !isAuthenticated) return null;
  return <MigrationBannerView url={url} />;
}
