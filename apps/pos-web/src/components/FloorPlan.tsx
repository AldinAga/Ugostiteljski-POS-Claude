import type { VenueTable } from '@/stores';
import type { GuestRequestType } from '@/stores/guestRequests';
import { GuestRequestIcon } from './GuestRequestIcon';

const REQUEST_TEXT: Record<GuestRequestType, string> = {
  call_waiter: 'poziva konobara',
  request_bill: 'traži račun',
};

const STATUS_LABELS: Record<VenueTable['status'], string> = {
  available: 'Slobodan',
  occupied: 'Zauzet',
  reserved: 'Rezervisan',
  cleaning: 'Čišćenje',
  maintenance: 'Održavanje',
  closed: 'Zatvoren',
};

/**
 * Explicit shape (set in admin-web's floor-plan editor, `settings.shape`) always wins.
 * Tables created before that feature existed carry no such value, so they fall back to
 * the original capacity-based guess -- bigger tables get a bigger, squarer footprint,
 * since a round two-top and a rectangular six-top should not look the same on the plan.
 */
function resolveShape(table: VenueTable): 'round' | 'square' | 'rectangle' {
  return table.settings?.shape ?? (table.capacity > 4 ? 'square' : 'round');
}

interface FloorPlanProps {
  tables: VenueTable[];
  onSelect: (table: VenueTable) => void;
  // Overrides which tables are tappable. Defaults to free tables (seat a party) and occupied
  // ones (reopen the bill already running there); reserved/cleaning/etc. stay disabled.
  // QR-code mode passes () => true: a table's printed code is worth reprinting regardless
  // of whether it's currently occupied, reserved, or being cleaned.
  isSelectable?: (table: VenueTable) => boolean;
  // When set, tables it rejects recede so the matching ones stand out at a glance
  // ("where are my free tables?") without hiding the rest of the room.
  isHighlighted?: ((table: VenueTable) => boolean) | null;
  // Open guest requests per table id (feature #4). A table with any gets a pulsing badge
  // that is its own button: the table button opens the bill, the badge opens the requests.
  requestTypesByTable?: Record<string, GuestRequestType[]>;
  onRequestsTap?: (tableId: string) => void;
}

/**
 * Renders tables at their real x/y position (tables.position, set by cloud-api's seed/admin
 * catalog) scaled into the plan's own box, instead of a generic grid -- this is the point of a
 * floor plan: a cashier recognises "the corner table" by where it sits, not by reading a label.
 *
 * Positions are normalised to the bounding box of the CURRENT area's tables (not the whole
 * venue), so each area fills the plan regardless of what raw coordinate range its tables happen
 * to use, and are expressed as percentages -- so the plan is responsive with zero JS
 * measurement: it just scales with its container's width via `aspect-ratio`.
 */
const defaultIsSelectable = (table: VenueTable) =>
  table.status === 'available' || table.status === 'occupied';

export function FloorPlan({
  tables,
  onSelect,
  isSelectable = defaultIsSelectable,
  isHighlighted = null,
  requestTypesByTable = {},
  onRequestsTap,
}: FloorPlanProps) {
  if (tables.length === 0) return null;

  const xs = tables.map((t) => t.position?.x ?? 0);
  const ys = tables.map((t) => t.position?.y ?? 0);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  // A single table, or every table sharing an axis, would divide by zero -- fall back to
  // centering instead of collapsing everything onto one edge.
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const PAD = 14;
  const USABLE = 100 - PAD * 2;

  return (
    <div className="floor-plan">
      {tables.map((table) => {
        const x = table.position?.x ?? 0;
        const y = table.position?.y ?? 0;
        const px = spanX === 0 ? 50 : PAD + ((x - minX) / spanX) * USABLE;
        const py = spanY === 0 ? 50 : PAD + ((y - minY) / spanY) * USABLE;
        const shape = resolveShape(table);
        const label = table.name?.trim() || `Sto ${table.number}`;
        const selectable = isSelectable(table);
        const dimmed = isHighlighted !== null && !isHighlighted(table);
        const requestTypes = requestTypesByTable[table.id] ?? [];

        return (
          <div
            key={table.id}
            className={`floor-table-wrap${dimmed ? ' floor-table-wrap--dimmed' : ''}`}
            style={{ left: `${px}%`, top: `${py}%` }}
          >
            <button
              type="button"
              className={`floor-table floor-table--${shape} floor-table--${table.status}`}
              disabled={!selectable}
              onClick={() => onSelect(table)}
              aria-label={`${label}, ${table.capacity} mesta, ${STATUS_LABELS[table.status]}`}
            >
              <span className="floor-table-number">{table.number}</span>
              <span className="floor-table-capacity">{table.capacity}</span>
            </button>
            <span className="floor-table-label">{label}</span>
            {requestTypes.length > 0 && (
              <button
                type="button"
                className="floor-table-request"
                onClick={() => onRequestsTap?.(table.id)}
                aria-label={`${label}: ${requestTypes.map((t) => REQUEST_TEXT[t]).join(', ')}`}
              >
                {/* The button is the 48px hit area; this ~36px pill is all that is drawn,
                    so the badge does not cover neighbouring tables. */}
                <span className="floor-table-request-pill" aria-hidden="true">
                  {requestTypes.map((t) => (
                    <GuestRequestIcon key={t} type={t} size={20} />
                  ))}
                </span>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
