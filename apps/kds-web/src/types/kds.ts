/**
 * KDS domain types.
 *
 * These mirror the contracts exposed by the cloud-api KDS module
 * (apps/cloud-api/src/modules/kds/kds.service.ts & kds.dto.ts).
 */

/** Kuhinjska stanica (kitchenStations tablica). */
export interface KDSStation {
  id: string;
  tenantId: string;
  locationId: string;
  code: string;
  name: string;
  displayOrder: number;
  settings: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Statusi stavki koje KDS „bump-uje" naprijed. */
export type ItemStatus = 'sent' | 'preparing' | 'ready';

/** Dozvoljeni bump targeti (sent → preparing → ready, skok sent → ready). */
export type BumpTarget = 'preparing' | 'ready';

/**
 * SLA stanje (FAZA 3 §39-41), server-computed u `KdsService.getBoard` po
 * pragovima stanice (`station.slaWarningSeconds`/`slaCriticalSeconds`) —
 * klijent ne izračunava pragove sam, samo prikazuje ono što server vrati.
 */
export type SlaState = 'ok' | 'warning' | 'critical';

/** Stavka na board-u (dodijeljena stanici, još nije gotova). */
export interface BoardItem {
  id: string;
  productName: string;
  variantName: string | null;
  quantity: number;
  /** 'cancelled' only together with `offBoard` (site-gateway #442). */
  status: ItemStatus | 'cancelled';
  kitchenStation: string | null;
  note: string | null;
  seatNumber: number | null;
  course: number | null;
  displayOrder: number | null;
  sentAt: string | null;
  elapsedSeconds: number;
  slaState: SlaState;
  modifiers: BoardItemModifier[];
  /** Site gateway only: a local bump of this item is not yet confirmed by the cloud. */
  pendingSync?: boolean;
  /** Site gateway only: sent without a station, so it is on every station's board (kitchenStation null). */
  unrouted?: boolean;
  /** Site gateway only: the cloud refused this item's latest bump; the status shown is the kitchen's. */
  syncFailed?: boolean;
  /**
   * Site gateway only: the gateway's raw reason (English, may hold JSON). Never shown as is. On an
   * offBoard item one of: item_cancelled, item_cancelled_at_till, order_not_found, no_kitchen_ticket, invalid_payload,
   * transition_not_allowed, unknown.
   */
  syncFailedReason?: string | null;
  /**
   * Site gateway only (#442), absent unless true: the cloud cancelled the item while the kitchen's
   * tap was queued. Always with status 'cancelled' and syncFailed; never bumped (409
   * KDS_ITEM_CANCELLED), never counted as live work.
   */
  offBoard?: boolean;
  /** Site gateway only: item revision, informational; never sent back. */
  revision?: number;
  /** Site gateway, local source only: the item comes from the mirror and cannot be bumped offline. */
  mirrored?: boolean;
}

export interface BoardItemModifier {
  id: string;
  name: string;
  quantity: number;
  priceDeltaMinor: number;
}

/**
 * Stavka koja je nedavno postala "ready" (FAZA 3 §27 recall prozor —
 * `RECALL_WINDOW_SECONDS` na serveru). Nikad se ne meša sa `BoardItem[]`:
 * ready stavka NIJE deo aktivnog reda za pripremu, ali kuhinja ima kratak
 * prozor da je recall-uje (vrati na `preparing`) ako je bump bio greška.
 * Van tog prozora, stavka i dalje postoji (KDS-facing state), samo se ne
 * prikazuje ovde — recall endpoint i dalje radi, samo ne kroz ovaj UI.
 */
export interface ReadyBoardItem extends Omit<BoardItem, 'status'> {
  status: 'ready';
  /** Kada je stavka bump-ovana na ready — za "gotovo pre Nm" prikaz. */
  readyAt: string | null;
}

/** Narudžba na board-u (aktivne: sent / in_progress). */
export interface BoardOrder {
  orderId: string;
  orderNumber: string | number; // the cloud and the gateway mirror may send a number
  status: string;
  type: string;
  guestCount: number | null;
  tableId: string | null;
  tableName: string | null;
  areaName: string | null;
  note: string | null;
  openedAt: string;
  elapsedSeconds: number;
  /** Najgore (worst-of) SLA stanje među stavkama narudžbe — za bojenje kartice. */
  slaState: SlaState;
  items: BoardItem[];
  /** Nedavno-ready stavke (recall lane) — vidi `ReadyBoardItem`. */
  readyItems: ReadyBoardItem[];
  /** Site gateway only: the cloud does not know this order yet. */
  localOnly?: boolean;
  /** Site gateway only: true while `orderNumber` is the local `L-<n>`, until the cloud number is known. */
  orderNumberPending?: boolean;
}

/**
 * Optional fields the site gateway adds to the board (docs/kds-offline-gateway-design.md 2.4).
 * Absent from the cloud and from an older gateway, which reads as `source: 'cloud'`.
 */
export interface BoardSyncInfo {
  source?: 'cloud' | 'local';
  /** When the gateway last got this station's board from the cloud (ISO); null = never. */
  lastSyncedAt?: string | null;
  pendingSyncCount?: number;
  /** Gateway only: its local copy was never filled from the cloud, so an empty board proves nothing. */
  mirrorEmpty?: boolean;
  licenceLock?: 'expired' | null;
}

/** Odgovor GET /kds/board. */
export interface BoardResponse extends BoardSyncInfo {
  station: {
    id: string;
    code: string;
    name: string;
    /** SLA pragovi ove stanice (sekunde) — FAZA 3 §39, koristi se samo informativno na klijentu. */
    slaWarningSeconds?: number;
    slaCriticalSeconds?: number;
  };
  orders: BoardOrder[];
}

/** Zahtjev PATCH /kds/items/:itemId/bump. */
export interface BumpRequest {
  orderId: string;
  toStatus: BumpTarget;
  employeeId?: string;
  expectedRevision?: number;
}

/**
 * Body of a 2xx PATCH /kds/items/:itemId/bump from the site gateway: 202 = queued locally,
 * 200 with `noop` = the item was already at the target or further (`status` is its current one).
 * The cloud's own answer carries none of these fields.
 */
export interface BumpResponse {
  itemId?: string;
  orderId?: string;
  status?: string;
  revision?: number;
  pendingSync?: boolean;
  noop?: boolean;
  source?: 'cloud' | 'local';
  licenceLock?: 'expired' | null;
}

/** Zahtjev PATCH /kds/items/:itemId/recall (FAZA 3 §27). */
export interface RecallRequest {
  orderId: string;
  employeeId?: string;
  reason?: string;
  expectedRevision?: number;
}

export type ExpoStationStatus =
  'queued' | 'preparing' | 'partially_ready' | 'ready' | 'completed' | 'cancelled';

export interface ExpoStation {
  stationId: string;
  stationCode: string | null;
  stationName: string | null;
  status: ExpoStationStatus;
  ticketCount: number;
  oldestQueuedAt: string; // ISO
  readyAt: string | null; // ISO
}

export interface ExpoOrder {
  orderId: string;
  orderNumber: string | number;
  status: string;
  tableId: string | null;
  tableName: string | null;
  areaName: string | null;
  stations: ExpoStation[];
  overallState: string; // QUEUED | IN_PROGRESS | PARTIALLY_READY | READY | COMPLETED | CANCELLED
  allReady: boolean;
  oldestQueuedAt: string;
  allReadyAt: string | null;
}

export interface ExpoResponse {
  orders: ExpoOrder[];
  /** Set by the gateway when it answered from its own copy (the cloud was away). */
  source?: 'local';
  /** Gateway answer: when it last had the cloud's kitchen view; null = never. */
  lastSyncedAt?: string | null;
  /** Gateway answer: nothing local and nothing ever copied, so an empty list means unknown. */
  mirrorEmpty?: boolean;
}
