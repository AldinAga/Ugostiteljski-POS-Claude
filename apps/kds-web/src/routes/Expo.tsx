import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSettingsStore } from '@/stores/settingsStore';
import { useKDSStore } from '@/stores/kdsStore';
import { useExpoSync } from '@/hooks/useExpoSync';
import { useFullscreen } from '@/hooks/useFullscreen';
import { useInterval } from '@/hooks/useInterval';
import type { ExpoOrder } from '@/types/kds';
import { ExpoCard } from '@/components/ExpoCard';
import { servedByGateway } from '@/utils/gatewayMode';
import { staleLabel } from '@/utils/staleLabel';
import { cacheTimeLabel } from '@/utils/boardCache';
import { isHardLock } from '@/utils/licenceLock';
import { ConnectionLossBanner } from '@/components/ConnectionLossBanner';
import { useConnectionLossAlert } from '@/hooks/useConnectionLossAlert';
import { LicenceBanner } from '@/components/LicenceBanner';
import { ExpoReadyAnnouncer } from '@/components/ExpoReadyAnnouncer';
import { BackToTop } from '@/components/BackToTop';
// The top bar is deliberately the same markup and look as the station board's.
import station from './Station.module.css';
import styles from './Expo.module.css';

// NaN in a comparator makes the order undefined; an invalid date counts as oldest.
const queuedMs = (o: ExpoOrder) => Date.parse(o.oldestQueuedAt) || 0;
/** "Nije uživo od HH:MM" for the gateway's own copy; no time when it never had the cloud's view. */
function localLabel(since: string | null): string {
  const at = since ? new Date(since) : null;
  return at && !Number.isNaN(at.getTime())
    ? `Nije uživo od ${at.toLocaleTimeString('hr-HR', { hour: '2-digit', minute: '2-digit' })}`
    : 'Nije uživo';
}

// Stable, so the sort memo and the ready announcer do not see a new list every render.
const NO_ORDERS: ExpoOrder[] = [];

// The board is a plain div: Layout already provides the page's one <main>.
export function Expo() {
  // Behind the gateway there is no Dashboard to go back to.
  const gateway = servedByGateway();
  const locationId = useSettingsStore((s) => s.locationId);
  const fullscreenOnStart = useSettingsStore((s) => s.fullscreen);
  const {
    orders: syncedOrders,
    error,
    loading,
    lastUpdatedAt,
    refused,
    cachedAt,
    outage,
    localCopy,
  } = useExpoSync(locationId || null);
  const { isFullscreen, toggleFullscreen } = useFullscreen();
  // A blocked licence or none at all shows no orders (owner's decision), whichever screen raised it.
  const blocked = useKDSStore((s) => isHardLock(s.licenceLocked));
  const orders = blocked ? NO_ORDERS : syncedOrders;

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
  // Only a lost link alarms. A licence lock (cloud answering), a codeless 401, a 500 or a pending
  // screen show their own text; "check the network" and a reload would not help.
  const connectionLost = useConnectionLossAlert(!!locationId, !outage);

  return (
    <div className={station.page}>
      <ConnectionLossBanner lost={connectionLost} />
      <LicenceBanner now={now} boardLoaded={connected} />
      <ExpoReadyAnnouncer orders={orders} loaded={lastUpdatedAt !== null} />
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
      {!blocked && !connected && lastUpdatedAt !== null && (
        <div className={station.errorText} role="status">
          {staleLabel(lastUpdatedAt)}
        </div>
      )}

      {!blocked && cachedAt != null && (
        <div className={station.warningText} role="status">
          {cacheTimeLabel(cachedAt)}
        </div>
      )}

      {/* The gateway answered from its own copy: say so, and since when (the Header chip does the same). */}
      {!blocked && localCopy && (
        <div className={station.warningText} role="status">
          {localLabel(localCopy.since)}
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
      ) : blocked ? null : loading && lastUpdatedAt === null ? (
        <div className={station.empty} role="status">
          Učitavanje…
        </div>
      ) : sorted.length === 0 &&
        (error || (lastUpdatedAt === null && cachedAt == null && refused)) ? (
        // The read fails (or was never allowed): an empty last read is stale, "no orders" would be a claim we cannot make.
        <div className={station.empty}>
          <h2>Narudžbe trenutno nisu dostupne</h2>
        </div>
      ) : sorted.length === 0 && localCopy?.empty ? (
        // Nothing local and nothing ever copied: an empty list is unknown, not a quiet kitchen.
        <div className={station.empty}>
          <h2>Lokalna kopija još nije popunjena. Sačekaj vezu sa oblakom.</h2>
        </div>
      ) : sorted.length === 0 ? (
        <div className={station.empty}>
          <h2>Nema narudžbi u pripremi</h2>
        </div>
      ) : (
        // Expo cards hold no control: a focusable, named region lets the keyboard scroll the grid.
        <div
          className={styles.grid}
          data-no-select="true"
          ref={gridRef}
          tabIndex={0}
          role="region"
          aria-label="Narudžbe"
        >
          {sorted.map((order) => (
            <ExpoCard key={order.orderId} order={order} now={now} />
          ))}
          <BackToTop target={gridRef} />
        </div>
      )}
    </div>
  );
}
