import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FloorPlan, Logo, TableQrModal, TouchButton } from '@/components';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';
import type { VenueTable } from '@/stores';

export function TablesPage() {
  const navigate = useNavigate();
  const { user, logout } = useAuthStore();
  const resolveLocationId = useCartStore((state) => state.resolveLocationId);
  const selectTable = useCartStore((state) => state.selectTable);
  const { areas, tables, isLoading, error, loaded, fetchTables } = useTablesStore();

  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(null);
  // QR mode repurposes the same floor plan for a different action: tapping a table opens its
  // printable guest-ordering code instead of seating a party there. A separate mode (rather
  // than always showing both actions per table) keeps the plan's tiles as uncluttered as the
  // seating view they already are.
  const [qrMode, setQrMode] = useState(false);
  const [qrTable, setQrTable] = useState<VenueTable | null>(null);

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
    if (qrMode) {
      setQrTable(table);
      return;
    }
    if (table.status !== 'available') return;
    const label = table.name?.trim() || `Sto ${table.number}`;
    selectTable(table.id, label);
    navigate('/orders');
  }

  function tableLabel(table: VenueTable) {
    return table.name?.trim() || `Sto ${table.number}`;
  }

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <div className="pos-header-brand">
          <Logo wordmark={false} />
          <h1 className="gradient-heading">Izbor stola</h1>
        </div>
        <div className="pos-header-actions">
          <span className="pos-employee">
            {user?.employeeCode || [user?.firstName, user?.lastName].filter(Boolean).join(' ')}
          </span>
          <TouchButton
            variant={qrMode ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setQrMode((prev) => !prev)}
          >
            QR kodovi
          </TouchButton>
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
              <button
                key={area.id}
                type="button"
                className={`category-tab${selectedAreaId === area.id ? ' category-tab--active' : ''}`}
                onClick={() => setSelectedAreaId(area.id)}
              >
                {area.name}
              </button>
            ))}
          </div>
        )}

        {isLoading && !loaded && <div className="pos-loading">Učitavanje stolova…</div>}

        {loaded && visibleTables.length === 0 && (
          <p className="pos-empty">Nema stolova u ovoj prostoriji.</p>
        )}

        <FloorPlan
          tables={visibleTables}
          onSelect={handleSelect}
          isSelectable={qrMode ? () => true : undefined}
        />
      </div>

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
