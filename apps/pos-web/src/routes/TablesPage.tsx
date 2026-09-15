import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { TouchButton } from '@/components';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';
import type { VenueTable } from '@/stores';

const STATUS_LABELS: Record<VenueTable['status'], string> = {
  available: 'Slobodan',
  occupied: 'Zauzet',
  reserved: 'Rezervisan',
  cleaning: 'Čišćenje',
  maintenance: 'Održavanje',
  closed: 'Zatvoren',
};

export function TablesPage() {
  const navigate = useNavigate();
  const { user, logout } = useAuthStore();
  const resolveLocationId = useCartStore((state) => state.resolveLocationId);
  const selectTable = useCartStore((state) => state.selectTable);
  const { areas, tables, isLoading, error, loaded, fetchTables } = useTablesStore();

  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(null);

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

  function handleRetry() {
    resolveLocationId()
      .then((locationId) => fetchTables(locationId))
      .catch(() => {});
  }

  function handleSelect(table: VenueTable) {
    if (table.status !== 'available') return;
    const label = table.name?.trim() || `Sto ${table.number}`;
    selectTable(table.id, label);
    navigate('/orders');
  }

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <h1>Izbor stola</h1>
        <div className="pos-header-actions">
          <span className="pos-employee">
            {user?.employeeCode || [user?.firstName, user?.lastName].filter(Boolean).join(' ')}
          </span>
          <TouchButton variant="secondary" size="sm" onClick={() => void logout()}>
            Odjava
          </TouchButton>
        </div>
      </header>

      {error && (
        <div className="banner banner--error" role="alert">
          {error}
          <TouchButton variant="secondary" size="sm" onClick={handleRetry}>
            Pokušaj ponovo
          </TouchButton>
        </div>
      )}

      <div className="tables-body">
        {areas.length > 1 && (
          <div className="category-tabs">
            {areas.map((area) => (
              <TouchButton
                key={area.id}
                variant={selectedAreaId === area.id ? 'primary' : 'secondary'}
                size="lg"
                onClick={() => setSelectedAreaId(area.id)}
                className="category-tab"
              >
                {area.name}
              </TouchButton>
            ))}
          </div>
        )}

        {isLoading && !loaded && <div className="pos-loading">Učitavanje stolova…</div>}

        <div className="table-grid">
          {visibleTables.map((table) => (
            <button
              key={table.id}
              type="button"
              className={`table-tile table-tile--${table.status}`}
              disabled={table.status !== 'available'}
              onClick={() => handleSelect(table)}
            >
              <span className="table-tile-number">
                {table.name?.trim() || `Sto ${table.number}`}
              </span>
              <span className="table-tile-capacity">{table.capacity} mesta</span>
              <span className="table-tile-status">{STATUS_LABELS[table.status]}</span>
            </button>
          ))}
          {loaded && visibleTables.length === 0 && (
            <p className="pos-empty">Nema stolova u ovoj prostoriji.</p>
          )}
        </div>
      </div>
    </div>
  );
}
