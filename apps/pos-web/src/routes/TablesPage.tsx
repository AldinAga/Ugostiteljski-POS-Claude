import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AddDeviceDialog,
  canAddDevice,
  FloorPlan,
  GuestRequestIcon,
  GuestRequestsPanel,
  LicenceLockBanner,
  LicenceGraceNotice,
  Logo,
  TableQrModal,
  ThemeToggle,
  TouchButton,
} from '@/components';
import { BackToTop } from '@/components/BackToTop';
import { DemoChip } from '@/components/DemoChip';
import {
  FISCAL_PERMISSIONS,
  TRAINING_PERMISSION,
  hasPermission,
} from '@/features/fiscal/fiscalFlow';
import { useNow } from '@/hooks';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { useGuestRequestsStore, type GuestRequestType } from '@/stores/guestRequests';
import type { VenueTable } from '@/stores';
import { tablesNotice } from './tablesNotice';

type SummaryStatus = 'available' | 'occupied' | 'reserved' | 'other';

const SUMMARY: { key: SummaryStatus; label: string }[] = [
  { key: 'available', label: 'Slobodno' },
  { key: 'occupied', label: 'Zauzeto' },
  { key: 'reserved', label: 'Rezervisano' },
  { key: 'other', label: 'Nedostupno' },
];

function summaryKey(status: VenueTable['status']): SummaryStatus {
  return status === 'available' || status === 'occupied' || status === 'reserved'
    ? status
    : 'other';
}

function greeting(hour: number) {
  if (hour >= 5 && hour < 12) return 'Dobro jutro';
  if (hour >= 12 && hour < 18) return 'Dobar dan';
  return 'Dobro veče';
}

const timeFormat = new Intl.DateTimeFormat('sr-Latn-RS', { hour: '2-digit', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat('sr-Latn-RS', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

export function TablesPage() {
  const navigate = useNavigate();
  const { user, logout } = useAuthStore();
  const resolveLocationId = useCartStore((state) => state.resolveLocationId);
  const selectTable = useCartStore((state) => state.selectTable);
  const resumeTableOrder = useCartStore((state) => state.resumeTableOrder);
  const locationError = useCartStore((state) => state.error);
  const lockActive = useLicenceLockStore((state) => state.lock !== null);
  const { areas, tables, isLoading, error, loaded, fromCache, fetchTables } = useTablesStore();
  // The statuses on screen cannot be trusted while the licence is locked or while the plan is
  // the cached one: the lock can lift (banner re-check) long before the live plan is read again.
  const licenceLocked = lockActive || fromCache;

  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(null);
  // QR mode repurposes the same floor plan for a different action: tapping a table opens its
  // printable guest-ordering code instead of seating a party there. A separate mode (rather
  // than always showing both actions per table) keeps the plan's tiles as uncluttered as the
  // seating view they already are.
  const [qrMode, setQrMode] = useState(false);
  const [addDeviceOpen, setAddDeviceOpen] = useState(false);
  const [qrTable, setQrTable] = useState<VenueTable | null>(null);
  // Tapping a summary chip spotlights that status on the plan; tapping it again clears it.
  const [highlight, setHighlight] = useState<SummaryStatus | null>(null);
  const now = useNow(60_000);
  const openRequests = useGuestRequestsStore((s) => s.open);
  // undefined = panel closed; null = all requests; string = one table's requests.
  const [requestsPanel, setRequestsPanel] = useState<string | null | undefined>(undefined);
  const closeRequestsPanel = useCallback(() => setRequestsPanel(undefined), []);
  const requestCount = Object.keys(openRequests).length;
  const requestTypesByTable = useMemo(() => {
    const map: Record<string, GuestRequestType[]> = {};
    for (const r of Object.values(openRequests)) {
      const types = (map[r.tableId] ??= []);
      // One icon per type: two "call waiter" taps on one table are still one badge glyph.
      if (!types.includes(r.type)) types.push(r.type);
    }
    return map;
  }, [openRequests]);

  useEffect(() => {
    let cancelled = false;
    resolveLocationId()
      .then((locationId) => {
        if (!cancelled) void fetchTables(locationId);
      })
      .catch(() => {
        // Surfaced via resolveLocationId's own `error` state on the cart store; nothing
        // further to do here.
      });
    return () => {
      cancelled = true;
    };
  }, [resolveLocationId, fetchTables]);

  // The lock lifted while the cached plan is still on screen: read the live plan so statuses are
  // real again. If the cloud still refuses, the fetch falls back to the cache and the page stays
  // untrusting. It waits for a fetch already in flight (fetchTables ignores a call made during
  // one, which would leave the cached plan on screen for good) and runs once per lifted lock, so
  // a failing read cannot loop; the notice's retry button covers that case.
  const refetchedSinceLift = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (lockActive || !fromCache) {
      if (lockActive) refetchedSinceLift.current = false;
      return;
    }
    if (isLoading || refetchedSinceLift.current) return;
    refetchedSinceLift.current = true;
    resolveLocationId()
      .then((locationId) => fetchTables(locationId))
      .catch(() => {});
  }, [lockActive, fromCache, isLoading, resolveLocationId, fetchTables]);

  useEffect(() => {
    if (!selectedAreaId && areas.length > 0) {
      setSelectedAreaId(areas[0].id);
    }
  }, [areas, selectedAreaId]);

  const visibleTables = useMemo(
    () =>
      tables
        .filter((table) => (selectedAreaId ? table.areaId === selectedAreaId : true))
        .sort((a, b) => a.number - b.number),
    [tables, selectedAreaId]
  );

  // Counts cover the whole venue, not just the open area: "how full are we" is a venue question.
  const counts = useMemo(() => {
    const result: Record<SummaryStatus, number> = {
      available: 0,
      occupied: 0,
      reserved: 0,
      other: 0,
    };
    for (const table of tables) result[summaryKey(table.status)] += 1;
    return result;
  }, [tables]);

  const freeByArea = useMemo(() => {
    const result = new Map<string, number>();
    for (const table of tables) {
      if (table.status === 'available')
        result.set(table.areaId, (result.get(table.areaId) ?? 0) + 1);
    }
    return result;
  }, [tables]);

  const isHighlighted = useMemo(
    () =>
      highlight === null ? null : (table: VenueTable) => summaryKey(table.status) === highlight,
    [highlight]
  );

  const notice = tablesNotice({
    isLoading,
    loaded,
    tableCount: tables.length,
    visibleCount: visibleTables.length,
    tablesError: error,
    locationError,
  });

  function handleRetry() {
    resolveLocationId()
      .then((locationId) => fetchTables(locationId))
      .catch(() => {});
  }

  function handleSelect(table: VenueTable) {
    if (qrMode) {
      setQrTable(table);
      return;
    }
    // While the licence is locked the plan may be a cached one whose status is out of date (a
    // table cached as reserved can have been given a bill since), so every table can be opened
    // and is looked up on the gateway: a bill opened since is found, an empty table stays empty.
    if (!licenceLocked && table.status !== 'available' && table.status !== 'occupied') return;
    const label = table.name?.trim() || `Sto ${table.number}`;
    selectTable(table.id, label);
    // An occupied table already has a bill: load it rather than start a second one. Not
    // awaited -- the order screen opens at once and fills in, and any product tapped before
    // the lookup lands waits for it inside the cart store (ensureOrder).
    if (table.status === 'occupied' || licenceLocked) void resumeTableOrder();
    navigate('/orders');
  }

  function tableLabel(table: VenueTable) {
    return table.name?.trim() || `Sto ${table.number}`;
  }

  return (
    <div className="pos-screen pos-screen--ambient">
      <header className="pos-header pos-header--glass">
        <div className="pos-header-brand">
          <Logo wordmark={false} />
          <div className="pos-header-titles">
            <h1 className="gradient-heading">Izbor stola</h1>
            <span className="pos-greeting">
              {greeting(now.getHours())}
              {user?.firstName ? `, ${user.firstName}` : ''}
            </span>
          </div>
          <DemoChip />
        </div>
        <div className="pos-header-actions">
          <div
            className="pos-clock"
            aria-label={`${dateFormat.format(now)}, ${timeFormat.format(now)}`}
          >
            <span className="pos-clock-time">{timeFormat.format(now)}</span>
            <span className="pos-clock-date">{dateFormat.format(now)}</span>
          </div>
          <span className="pos-employee">
            {user?.employeeCode || [user?.firstName, user?.lastName].filter(Boolean).join(' ')}
          </span>
          {requestCount > 0 && (
            <button
              type="button"
              className="guest-requests-counter"
              onClick={() => setRequestsPanel(null)}
              aria-label={`Zahtevi gostiju: ${requestCount}`}
            >
              <GuestRequestIcon type="call_waiter" size={18} />
              <span className="guest-requests-counter-count" aria-live="polite">
                {requestCount}
              </span>
            </button>
          )}
          <ThemeToggle />
          <TouchButton
            variant={qrMode ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setQrMode((prev) => !prev)}
          >
            QR kodovi
          </TouchButton>
          {Object.values(FISCAL_PERMISSIONS).some((key) =>
            hasPermission(user?.permissions, key)
          ) && (
            <TouchButton variant="secondary" size="sm" onClick={() => navigate('/fiscal')}>
              Nedavni računi
            </TouchButton>
          )}
          {hasPermission(user?.permissions, TRAINING_PERMISSION) && (
            <TouchButton
              variant="secondary"
              size="sm"
              onClick={() => navigate('/fiscal/test-mode')}
            >
              Test režim
            </TouchButton>
          )}
          {canAddDevice(user?.permissions) && (
            <TouchButton variant="secondary" size="sm" onClick={() => navigate('/fiscal/profile')}>
              Fiskalni profil
            </TouchButton>
          )}
          {canAddDevice(user?.permissions) && (
            <TouchButton variant="secondary" size="sm" onClick={() => setAddDeviceOpen(true)}>
              Uređaji koji čekaju
            </TouchButton>
          )}
          <TouchButton variant="secondary" size="sm" onClick={() => void logout()}>
            Odjava
          </TouchButton>
        </div>
      </header>

      {qrMode && (
        <div className="banner banner--info" role="status">
          Dodirnite sto da prikažete i odštampate njegov QR kod za samostalno naručivanje.
        </div>
      )}

      <LicenceLockBanner />
      <LicenceGraceNotice />

      {notice?.kind === 'error' && (
        <div className="banner banner--error" role="alert">
          {notice.text}
          <TouchButton variant="secondary" size="sm" onClick={handleRetry}>
            Pokušaj ponovo
          </TouchButton>
        </div>
      )}

      <div className="tables-body" ref={bodyRef}>
        {loaded && tables.length > 0 && (
          <div className="table-summary" role="group" aria-label="Pregled stolova po statusu">
            {SUMMARY.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                className={`table-summary-chip table-summary-chip--${key}${
                  highlight === key ? ' table-summary-chip--active' : ''
                }`}
                aria-pressed={highlight === key}
                onClick={() => setHighlight((prev) => (prev === key ? null : key))}
              >
                <span className="table-summary-dot" aria-hidden="true" />
                <span className="table-summary-count">{counts[key]}</span>
                <span className="table-summary-label">{label}</span>
              </button>
            ))}
          </div>
        )}

        {areas.length > 1 && (
          <div className="category-tabs">
            {areas.map((area) => {
              const free = freeByArea.get(area.id) ?? 0;
              return (
                <button
                  key={area.id}
                  type="button"
                  className={`category-tab${selectedAreaId === area.id ? ' category-tab--active' : ''}`}
                  onClick={() => setSelectedAreaId(area.id)}
                >
                  {area.name}
                  <span className="category-tab-badge" aria-label={`${free} slobodnih`}>
                    {free}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {notice?.kind === 'loading' && <div className="pos-loading">{notice.text}</div>}

        {notice?.kind === 'empty' && <p className="pos-empty">{notice.text}</p>}

        <FloorPlan
          tables={visibleTables}
          onSelect={handleSelect}
          isSelectable={qrMode || licenceLocked ? () => true : undefined}
          isHighlighted={isHighlighted}
          requestTypesByTable={requestTypesByTable}
          onRequestsTap={(tableId) => setRequestsPanel(tableId)}
        />
      </div>
      <BackToTop scrollRef={bodyRef} />

      {requestsPanel !== undefined && (
        <GuestRequestsPanel tableId={requestsPanel} onClose={closeRequestsPanel} />
      )}

      {addDeviceOpen && <AddDeviceDialog onClose={() => setAddDeviceOpen(false)} />}

      {qrTable && (
        <TableQrModal
          tableId={qrTable.id}
          tableLabel={tableLabel(qrTable)}
          onClose={() => setQrTable(null)}
        />
      )}
    </div>
  );
}
