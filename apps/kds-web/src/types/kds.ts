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
  status: ItemStatus;
  kitchenStation: string | null;
  note: string | null;
  seatNumber: number | null;
  course: number | null;
  displayOrder: number | null;
  sentAt: string | null;
  elapsedSeconds: number;
  slaState: SlaState;
  modifiers: BoardItemModifier[];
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
  orderNumber: string;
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
}

/** Odgovor GET /kds/board. */
export interface BoardResponse {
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
}
