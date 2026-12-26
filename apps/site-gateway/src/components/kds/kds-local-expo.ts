/**
 * The expo view (one line per order, one cell per station) built from what the gateway holds, in the
 * same shape as the cloud's GET /kds/expo (cloud-api KdsService.getExpo), so kds-web's Expo screen
 * needs no second code path. Pure: the service gathers the rows, this folds them.
 *
 * Aggregate status mirrors the cloud's deriveAggregateStatus over the items that are still live:
 * any preparing -> preparing, all ready -> ready, some ready -> partially_ready, else queued.
 * An item cancelled at the till (or in the cloud) is not expedited, so it is not a row here; an
 * order left with no live item drops out, as the cloud drops an order with no production ticket.
 */

export type ExpoItemStatus = 'queued' | 'preparing' | 'ready';
export type ExpoStationStatus = 'queued' | 'preparing' | 'partially_ready' | 'ready';

/** One live kitchen item, as the service read it (local row or cloud copy). */
export interface ExpoRow {
  orderId: string;
  orderNumber: string | number;
  orderStatus: string;
  tableId: string | null;
  tableName: string | null;
  areaName: string | null;
  /** The station as the item carries it: a code or a UUID; null/empty = sent without a station. */
  stationKey: string | null;
  status: ExpoItemStatus;
  sentAt: string;
  readyAt: string | null;
}

export interface ExpoStationInfo {
  stationId: string;
  stationCode: string | null;
  stationName: string | null;
}

export interface ExpoStationCell extends ExpoStationInfo {
  status: ExpoStationStatus;
  ticketCount: number;
  oldestQueuedAt: string;
  readyAt: string | null;
}

export interface ExpoOrderLine {
  orderId: string;
  orderNumber: string | number;
  status: string;
  tableId: string | null;
  tableName: string | null;
  areaName: string | null;
  stations: ExpoStationCell[];
  overallState: string;
  allReady: boolean;
  oldestQueuedAt: string;
  allReadyAt: string | null;
}

/** An item sent without a station is shown in a cell of its own: it must not vanish from expo. */
export const UNROUTED_STATION_ID = 'unrouted';
export const UNROUTED_STATION_NAME = 'Bez stanice';

const OVERALL_LABELS: Record<ExpoStationStatus, string> = {
  queued: 'QUEUED',
  preparing: 'IN_PROGRESS',
  partially_ready: 'PARTIALLY_READY',
  ready: 'READY',
};

function aggregate(statuses: string[]): ExpoStationStatus {
  if (statuses.some((s) => s === 'preparing' || s === 'partially_ready')) return 'preparing';
  if (statuses.every((s) => s === 'ready')) return 'ready';
  if (statuses.some((s) => s === 'ready')) return 'partially_ready';
  return 'queued';
}

const ms = (iso: string): number => Date.parse(iso);

export function buildExpo(
  rows: ExpoRow[],
  resolveStation: (key: string | null) => ExpoStationInfo
): ExpoOrderLine[] {
  const byOrder = new Map<string, ExpoRow[]>();
  for (const r of rows) byOrder.set(r.orderId, [...(byOrder.get(r.orderId) ?? []), r]);

  const lines: ExpoOrderLine[] = [];
  for (const items of byOrder.values()) {
    const head = items[0];
    const byStation = new Map<string, { info: ExpoStationInfo; items: ExpoRow[] }>();
    for (const it of items) {
      const info = resolveStation(it.stationKey);
      const cell = byStation.get(info.stationId) ?? { info, items: [] };
      cell.items.push(it);
      byStation.set(info.stationId, cell);
    }
    const stations: ExpoStationCell[] = [...byStation.values()]
      .map(({ info, items: list }) => {
        const readyAts = list.filter((i) => i.readyAt).map((i) => ms(i.readyAt as string));
        return {
          ...info,
          status: aggregate(list.map((i) => i.status)),
          ticketCount: list.length,
          oldestQueuedAt: new Date(Math.min(...list.map((i) => ms(i.sentAt)))).toISOString(),
          readyAt: readyAts.length ? new Date(Math.max(...readyAts)).toISOString() : null,
        };
      })
      .sort((a, b) => (a.stationName ?? '').localeCompare(b.stationName ?? ''));

    const overall = aggregate(stations.map((s) => s.status));
    const allReady = overall === 'ready';
    const readyTimes = stations.filter((s) => s.readyAt).map((s) => ms(s.readyAt as string));
    lines.push({
      orderId: head.orderId,
      orderNumber: head.orderNumber,
      status: head.orderStatus,
      tableId: head.tableId,
      tableName: head.tableName,
      areaName: head.areaName,
      stations,
      overallState: OVERALL_LABELS[overall],
      allReady,
      oldestQueuedAt: new Date(Math.min(...items.map((i) => ms(i.sentAt)))).toISOString(),
      allReadyAt:
        allReady && readyTimes.length ? new Date(Math.max(...readyTimes)).toISOString() : null,
    });
  }
  return lines.sort((a, b) => ms(a.oldestQueuedAt) - ms(b.oldestQueuedAt));
}
