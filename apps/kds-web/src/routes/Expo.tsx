import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSettingsStore } from '@/stores/settingsStore';
import { useExpoSync } from '@/hooks/useExpoSync';
import { useFullscreen } from '@/hooks/useFullscreen';
import { useInterval } from '@/hooks/useInterval';
import type { ExpoOrder } from '@/types/kds';
import { ExpoCard } from '@/components/ExpoCard';
import { servedByGateway } from '@/utils/gatewayMode';
import { staleLabel } from '@/utils/staleLabel';
import { cacheTimeLabel } from '@/utils/boardCache';
import { ConnectionLossBanner } from '@/components/ConnectionLossBanner';
import { useConnectionLossAlert } from '@/hooks/useConnectionLossAlert';
import { LicenceBanner } from '@/components/LicenceBanner';
import { BackToTop } from '@/components/BackToTop';
// The top bar is deliberately the same markup and look as the station board's.
import station from './Station.module.css';
import styles from './Expo.module.css';

// NaN in a comparator makes the order undefined; an invalid date counts as oldest.
const queuedMs = (o: ExpoOrder) => Date.parse(o.oldestQueuedAt) || 0;

// The board is a plain div: Layout already provides the page's one <main>.
export function Expo() {
  // Behind the gateway there is no Dashboard to go back to.
  const gateway = servedByGateway();
  const locationId = useSettingsStore((s) => s.locationId);
  const fullscreenOnStart = useSettingsStore((s) => s.fullscreen);
  const { orders, error, loading, lastUpdatedAt, refused, cachedAt } = useExpoSync(
    locationId || null
  );
  const { isFullscreen, toggleFullscreen } = useFullscreen();

  const [now, setNow] = useState(() => Date.now());
  const gridRef = useRef<HTMLDivElement>(null);
  useInterval(() => setNow(Date.now()), 1000);

  useEffect(() => {
    if (fullscreenOnStart && !document.fullscreenElement) {
      void toggleFullscreen();
    }
  }, [fullscreenOnStart, toggleFullscreen]);

  // Ready orders first (the pass needs to hand them out), then longest waiting.
  const sorted = useMemo(
    () =>
      [...orders].sort(
        (a, b) => Number(b.allReady) - Number(a.allReady) || queuedMs(a) - queuedMs(b)
      ),
    [orders]
  );

  // A failed poll keeps the last orders on screen, so "connected" means the last poll worked.
  const connected = !error && !refused && lastUpdatedAt !== null;
  // A refused read (licence lock) is the cloud answering: no outage alarm, as on Station.
  const connectionLost = useConnectionLossAlert(!!locationId && !refused, !error);

  return (
    <div className={station.page}>
      <ConnectionLossBanner lost={connectionLost} />
      <LicenceBanner now={now} />
      <header className={station.topBar}>
        <div className={station.topLeft}>
          {/* Always shown: a gateway wall screen has no browser back button. */}
          <Link
            to="/dashboard"
            className={station.backLink}
            aria-label={gateway ? undefined : 'Nazad na stanice'}
          >
            {gateway ? '← Nazad' : '←'}
          </Link>
          <h1 className={station.stationTitle}>Expo</h1>
          {/* Refused read: the server answers, the banner explains; "Bez veze" would be false. */}
          {!refused && (
            <span
              className={`${station.status} ${
                connected ? station.statusOnline : station.statusOffline
              }`}
            >
              {connected ? 'Povezano' : 'Bez veze'}
            </span>
          )}
        </div>
        <div className={station.topRight}>
          <button
            className={station.fullscreenButton}
            onClick={() => void toggleFullscreen()}
            aria-label={isFullscreen ? 'Izađi iz fullscreen-a' : 'Uključi fullscreen'}
          >
            {isFullscreen ? '⊖' : '⛶'}
          </button>
        </div>
      </header>

      {error && (
        <div className={station.errorText} role="alert">
          {error}
        </div>
      )}
      {/* The kept orders are the last good poll; say how old they are. */}
      {!connected && lastUpdatedAt !== null && (
        <div className={station.errorText} role="status">
          {staleLabel(lastUpdatedAt)}
        </div>
      )}

      {cachedAt != null && (
        <div className={station.warningText} role="status">
          {cacheTimeLabel(cachedAt)}
        </div>
      )}

      {!locationId ? (
        <div className={station.empty}>
          <h2>Nije podešena lokacija</h2>
          {gateway ? (
            <p>Ovaj ekran nema lokal. Odvežite ga i zatražite odobrenje ponovo.</p>
          ) : (
            <>
              <p>
                Postavite <strong>VITE_KDS_LOCATION_ID</strong> (ili u Postavkama) da biste
                prikazali board.
              </p>
              <Link to="/settings" className={station.settingsLink}>
                Otvori postavke
              </Link>
            </>
          )}
        </div>
      ) : loading && lastUpdatedAt === null ? (
        <div className={station.empty} role="status">
          Učitavanje…
        </div>
      ) : sorted.length === 0 &&
        lastUpdatedAt === null &&
        cachedAt == null &&
        (error || refused) ? (
        // Nothing was ever loaded and the read fails: "no orders" would be a claim we cannot make.
        <div className={station.empty}>
          <h2>Narudžbe trenutno nisu dostupne</h2>
        </div>
      ) : sorted.length === 0 ? (
        <div className={station.empty}>
          <h2>Nema narudžbi u pripremi</h2>
        </div>
      ) : (
        <div className={styles.grid} data-no-select="true" ref={gridRef}>
          {sorted.map((order) => (
            <ExpoCard key={order.orderId} order={order} now={now} />
          ))}
          <BackToTop target={gridRef} />
        </div>
      )}
    </div>
  );
}
