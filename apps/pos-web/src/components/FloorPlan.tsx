import type { CSSProperties } from 'react';
import {
  TABLE_SIZE_DEFAULTS,
  TABLE_SIZE_MAX_FACTOR,
  TABLE_SIZE_MIN_FACTOR,
  isUsableSize,
} from '@pos/contracts';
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

/**
 * Scale factors relative to the shape's default size (@pos/contracts, in the admin floor-plan
 * editor's logical canvas units); 1/1 when the table has no usable `settings.size`.
 *
 * A table without a size is drawn at exactly the CSS size it always had (see `.floor-table` in
 * styles/index.css), so plans created before sizes existed look unchanged; a table WITH one is
 * that size times size / default, which keeps it scaling with the plan and keeps the
 * proportions between tables true. cloud-api rejects anything outside 0.5x..3x, so the clamp
 * here only ever bites on corrupt data.
 */
export function resolveScale(table: VenueTable): { sx: number; sy: number } {
  const size = table.settings?.size;
  if (!isUsableSize(size)) return { sx: 1, sy: 1 };
  const def = TABLE_SIZE_DEFAULTS[resolveShape(table)];
  const clampScale = (v: number) =>
    Math.min(TABLE_SIZE_MAX_FACTOR, Math.max(TABLE_SIZE_MIN_FACTOR, v));
  return { sx: clampScale(size.w / def.w), sy: clampScale(size.h / def.h) };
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

  const placed = tables.map((t) => ({
    id: t.id,
    px: spanX === 0 ? 50 : PAD + (((t.position?.x ?? 0) - minX) / spanX) * USABLE,
    py: spanY === 0 ? 50 : PAD + (((t.position?.y ?? 0) - minY) / spanY) * USABLE,
  }));

  // How wide (in % of plan width) a table's name may grow before it would run into the name of
  // its nearest neighbour in the same row. Labels are centred on their table, so two labels
  // that are each at most the distance between their centres wide never overlap. The CSS
  // floors this at the table's own width, so a name is never narrower than its table.
  // The room is also capped by the distance to the plan's nearer edge (twice that, since the
  // label is centred), so a long name on an outer table cannot run off the plan.
  const ROW_BAND = 12;
  const MAX_ROOM = 40;
  function labelRoom(id: string): number {
    const me = placed.find((p) => p.id === id)!;
    let room = MAX_ROOM;
    for (const other of placed) {
      if (other.id === id || Math.abs(other.py - me.py) >= ROW_BAND) continue;
      room = Math.min(room, Math.abs(other.px - me.px) * 0.95);
    }
    room = Math.min(room, 2 * Math.min(me.px, 100 - me.px));
    return Number(room.toFixed(1));
  }

  return (
    <div className="floor-plan">
      {tables.map((table) => {
        const { px, py } = placed.find((p) => p.id === table.id)!;
        const { sx, sy } = resolveScale(table);
        const shape = resolveShape(table);
        const label = table.name?.trim() || `Sto ${table.number}`;
        const selectable = isSelectable(table);
        const dimmed = isHighlighted !== null && !isHighlighted(table);
        const requestTypes = requestTypesByTable[table.id] ?? [];

        return (
          <div
            key={table.id}
            className={`floor-table-wrap floor-table-wrap--${shape}${dimmed ? ' floor-table-wrap--dimmed' : ''}`}
            data-table-id={table.id}
            style={
              {
                left: `${px}%`,
                top: `${py}%`,
                '--table-sx': sx,
                '--table-sy': sy,
                '--label-room': labelRoom(table.id),
              } as CSSProperties
            }
          >
            {/* The box is exactly the table's size and is what the button and the guest-request
                badge are anchored to. The name below may be much wider than the table; it is
                taken out of flow so it can never stretch the wrapper (which would drag the badge
                to the label's corner). */}
            <div className="floor-table-box">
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
            {/* The full name is always in the title: the label may still be ellipsised on a crowded
                plan, and a cashier can long-press / hover to read the rest. */}
            <span className="floor-table-label" title={label}>
              {label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
