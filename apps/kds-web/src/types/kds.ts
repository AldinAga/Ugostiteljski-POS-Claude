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
export type ItemStatus = "sent" | "preparing" | "ready";

/** Dozvoljeni bump targeti (sent → preparing → ready, skok sent → ready). */
export type BumpTarget = "preparing" | "ready";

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
  modifiers: BoardItemModifier[];
}

export interface BoardItemModifier {
  id: string;
  name: string;
  quantity: number;
  priceDeltaMinor: number;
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
  items: BoardItem[];
}

/** Odgovor GET /kds/board. */
export interface BoardResponse {
  station: {
    id: string;
    code: string;
    name: string;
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
