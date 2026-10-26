/** Application-wide constants for KDS Web */

/** Order status values - shared across POS and KDS */
export const ORDER_STATUS = {
  PENDING: 'pending',
  IN_PROGRESS: 'in-progress',
  READY: 'ready',
  CANCELLED: 'cancelled',
  SERVED: 'served',
} as const;

export type OrderStatus = (typeof ORDER_STATUS)[keyof typeof ORDER_STATUS];

/** Priority levels */
export const ORDER_PRIORITY = {
  NORMAL: 'normal',
  URGENT: 'urgent',
} as const;

export type OrderPriority = (typeof ORDER_PRIORITY)[keyof typeof ORDER_PRIORITY];

/** KDS stavke statusi - stanje na board-u (bump-uju se naprijed) */
export const KDS_ITEM_STATUS = {
  SENT: 'sent',
  PREPARING: 'preparing',
  READY: 'ready',
} as const;

export type KDSItemStatus = (typeof KDS_ITEM_STATUS)[keyof typeof KDS_ITEM_STATUS];

/**
 * WebSocket message types.
 *
 * BOARD_SYNC / BOARD_SUBSCRIBE / BOARD_SNAPSHOT_REQUEST match the cloud-api
 * KdsGateway protocol 1:1 (apps/cloud-api/src/modules/kds/kds.gateway.ts).
 * ORDERS_SYNC / ORDER_UPDATED / ORDER_REMOVED / STATION_STATUS are kept for
 * forward-compat with a future finer-grained delta protocol; the gateway
 * currently only ever sends full BOARD_SYNC snapshots.
 */
export const WS_MESSAGE_TYPES = {
  ORDERS_SYNC: 'orders:sync',
  ORDER_UPDATED: 'order:updated',
  ORDER_REMOVED: 'order:removed',
  BOARD_SYNC: 'board:sync',
  STATION_STATUS: 'station:status',
  /** Client -> server: subscribe to a station's board (sends an immediate BOARD_SYNC back). */
  BOARD_SUBSCRIBE: 'board:subscribe',
  /** Client -> server: ask for a fresh full snapshot without changing the subscription. */
  BOARD_SNAPSHOT_REQUEST: 'board:snapshot:request',
} as const;

/** Local storage keys */
export const STORAGE_KEYS = {
  KDS_SETTINGS: 'kds_settings',
} as const;

import { servedByGateway } from './gatewayMode';

/** Default settings */
export const DEFAULT_SETTINGS = {
  fullscreen: true,
  soundEnabled: import.meta.env.VITE_KDS_SOUND_ENABLED === 'true',
  autoRefreshInterval: Number(import.meta.env.VITE_KDS_AUTO_REFRESH_INTERVAL) || 5000,
  highContrast: true,
  largeFonts: true,
  /**
   * ID lokacije kojoj KDS pripada (potreban za API pozive). Behind the gateway it comes from the
   * pairing claim, never from the build: the environment value is not read there.
   */
  locationId: servedByGateway() ? '' : import.meta.env.VITE_KDS_LOCATION_ID || '',
  /** The station this screen shows (gateway mode); chosen on the screen or set by the claim. */
  kitchenStationId: null as string | null,
} as const;
