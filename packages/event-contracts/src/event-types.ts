/**
 * Standard Event Types
 *
 * Defines all domain event types in the system.
 * Event types follow the pattern: 'entity.action'
 */

/**
 * Order events
 */
export const ORDER_EVENTS = {
  CREATED: 'order.created',
  UPDATED: 'order.updated',
  ITEM_ADDED: 'order.item_added',
  ITEM_REMOVED: 'order.item_removed',
  ITEM_MODIFIED: 'order.item_modified',
  SUBMITTED: 'order.submitted',
  CONFIRMED: 'order.confirmed',
  PREPARING: 'order.preparing',
  READY: 'order.ready',
  SERVED: 'order.served',
  COMPLETED: 'order.completed',
  CANCELLED: 'order.cancelled',
  REFUNDED: 'order.refunded',
  SPLIT: 'order.split',
  MERGED: 'order.merged',
  TRANSFERRED: 'order.transferred',
} as const;

/**
 * Payment events
 */
export const PAYMENT_EVENTS = {
  INITIATED: 'payment.initiated',
  PROCESSING: 'payment.processing',
  COMPLETED: 'payment.completed',
  FAILED: 'payment.failed',
  REFUNDED: 'payment.refunded',
  PARTIALLY_REFUNDED: 'payment.partially_refunded',
  CANCELLED: 'payment.cancelled',
} as const;

/**
 * Table events
 */
export const TABLE_EVENTS = {
  OCCUPIED: 'table.occupied',
  CLEARED: 'table.cleared',
  RESERVED: 'table.reserved',
  RELEASED: 'table.released',
  TRANSFERRED: 'table.transferred',
  MERGED: 'table.merged',
  SPLIT: 'table.split',
} as const;

/**
 * Shift events
 */
export const SHIFT_EVENTS = {
  STARTED: 'shift.started',
  ENDED: 'shift.ended',
  CASH_DRAWER_OPENED: 'shift.cash_drawer_opened',
  CASH_DRAWER_CLOSED: 'shift.cash_drawer_closed',
  CASH_ADDED: 'shift.cash_added',
  CASH_REMOVED: 'shift.cash_removed',
  DECLARED: 'shift.declared',
} as const;

/**
 * Product events
 */
export const PRODUCT_EVENTS = {
  CREATED: 'product.created',
  UPDATED: 'product.updated',
  DELETED: 'product.deleted',
  PRICE_CHANGED: 'product.price_changed',
  AVAILABILITY_CHANGED: 'product.availability_changed',
  CATEGORY_CHANGED: 'product.category_changed',
} as const;

/**
 * Category events
 */
export const CATEGORY_EVENTS = {
  CREATED: 'category.created',
  UPDATED: 'category.updated',
  DELETED: 'category.deleted',
  REORDERED: 'category.reordered',
} as const;

/**
 * Customer events
 */
export const CUSTOMER_EVENTS = {
  CREATED: 'customer.created',
  UPDATED: 'customer.updated',
  DELETED: 'customer.deleted',
  LOYALTY_POINTS_ADDED: 'customer.loyalty_points_added',
  LOYALTY_POINTS_REDEEMED: 'customer.loyalty_points_redeemed',
} as const;

/**
 * Reservation events
 */
export const RESERVATION_EVENTS = {
  CREATED: 'reservation.created',
  CONFIRMED: 'reservation.confirmed',
  CANCELLED: 'reservation.cancelled',
  COMPLETED: 'reservation.completed',
  NO_SHOW: 'reservation.no_show',
  MODIFIED: 'reservation.modified',
} as const;

/**
 * Inventory events
 */
export const INVENTORY_EVENTS = {
  STOCK_UPDATED: 'inventory.stock_updated',
  STOCK_ADJUSTED: 'inventory.stock_adjusted',
  LOW_STOCK_ALERT: 'inventory.low_stock_alert',
  OUT_OF_STOCK: 'inventory.out_of_stock',
} as const;

/**
 * All event types union
 */
export type EventType =
  | (typeof ORDER_EVENTS)[keyof typeof ORDER_EVENTS]
  | (typeof PAYMENT_EVENTS)[keyof typeof PAYMENT_EVENTS]
  | (typeof TABLE_EVENTS)[keyof typeof TABLE_EVENTS]
  | (typeof SHIFT_EVENTS)[keyof typeof SHIFT_EVENTS]
  | (typeof PRODUCT_EVENTS)[keyof typeof PRODUCT_EVENTS]
  | (typeof CATEGORY_EVENTS)[keyof typeof CATEGORY_EVENTS]
  | (typeof CUSTOMER_EVENTS)[keyof typeof CUSTOMER_EVENTS]
  | (typeof RESERVATION_EVENTS)[keyof typeof RESERVATION_EVENTS]
  | (typeof INVENTORY_EVENTS)[keyof typeof INVENTORY_EVENTS];

/**
 * All event types as const object
 */
export const ALL_EVENT_TYPES = {
  ...ORDER_EVENTS,
  ...PAYMENT_EVENTS,
  ...TABLE_EVENTS,
  ...SHIFT_EVENTS,
  ...PRODUCT_EVENTS,
  ...CATEGORY_EVENTS,
  ...CUSTOMER_EVENTS,
  ...RESERVATION_EVENTS,
  ...INVENTORY_EVENTS,
} as const;
