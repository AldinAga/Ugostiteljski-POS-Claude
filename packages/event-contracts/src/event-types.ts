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
 * All event types as a single const object.
 *
 * Keys are namespaced (`ORDER_CREATED`, not `CREATED`). They HAVE to be: this
 * object used to be built by spreading the nine group objects into one flat
 * map, and the groups share short key names. `CREATED` appears in five groups,
 * `CANCELLED` in four, `UPDATED` / `DELETED` / `COMPLETED` / `REFUNDED` /
 * `TRANSFERRED` / `MERGED` / `SPLIT` / `CONFIRMED` in two or more. Later
 * spreads won, so the flat map held 44 of the 62 event types and
 * `ALL_EVENT_TYPES.CREATED` resolved to `'reservation.created'` - the last
 * group with that key. `'order.created'` was not in the object at all.
 *
 * Anything using `Object.values(ALL_EVENT_TYPES)` as a dispatch table or a
 * validation allowlist would therefore have silently rejected 18 legitimate
 * event types, `order.created` among them. event-types.test.ts asserts every
 * member of every group is present here.
 */
export const ALL_EVENT_TYPES = {
  // Order
  ORDER_CREATED: ORDER_EVENTS.CREATED,
  ORDER_UPDATED: ORDER_EVENTS.UPDATED,
  ORDER_ITEM_ADDED: ORDER_EVENTS.ITEM_ADDED,
  ORDER_ITEM_REMOVED: ORDER_EVENTS.ITEM_REMOVED,
  ORDER_ITEM_MODIFIED: ORDER_EVENTS.ITEM_MODIFIED,
  ORDER_SUBMITTED: ORDER_EVENTS.SUBMITTED,
  ORDER_CONFIRMED: ORDER_EVENTS.CONFIRMED,
  ORDER_PREPARING: ORDER_EVENTS.PREPARING,
  ORDER_READY: ORDER_EVENTS.READY,
  ORDER_SERVED: ORDER_EVENTS.SERVED,
  ORDER_COMPLETED: ORDER_EVENTS.COMPLETED,
  ORDER_CANCELLED: ORDER_EVENTS.CANCELLED,
  ORDER_REFUNDED: ORDER_EVENTS.REFUNDED,
  ORDER_SPLIT: ORDER_EVENTS.SPLIT,
  ORDER_MERGED: ORDER_EVENTS.MERGED,
  ORDER_TRANSFERRED: ORDER_EVENTS.TRANSFERRED,

  // Payment
  PAYMENT_INITIATED: PAYMENT_EVENTS.INITIATED,
  PAYMENT_PROCESSING: PAYMENT_EVENTS.PROCESSING,
  PAYMENT_COMPLETED: PAYMENT_EVENTS.COMPLETED,
  PAYMENT_FAILED: PAYMENT_EVENTS.FAILED,
  PAYMENT_REFUNDED: PAYMENT_EVENTS.REFUNDED,
  PAYMENT_PARTIALLY_REFUNDED: PAYMENT_EVENTS.PARTIALLY_REFUNDED,
  PAYMENT_CANCELLED: PAYMENT_EVENTS.CANCELLED,

  // Table
  TABLE_OCCUPIED: TABLE_EVENTS.OCCUPIED,
  TABLE_CLEARED: TABLE_EVENTS.CLEARED,
  TABLE_RESERVED: TABLE_EVENTS.RESERVED,
  TABLE_RELEASED: TABLE_EVENTS.RELEASED,
  TABLE_TRANSFERRED: TABLE_EVENTS.TRANSFERRED,
  TABLE_MERGED: TABLE_EVENTS.MERGED,
  TABLE_SPLIT: TABLE_EVENTS.SPLIT,

  // Shift
  SHIFT_STARTED: SHIFT_EVENTS.STARTED,
  SHIFT_ENDED: SHIFT_EVENTS.ENDED,
  SHIFT_CASH_DRAWER_OPENED: SHIFT_EVENTS.CASH_DRAWER_OPENED,
  SHIFT_CASH_DRAWER_CLOSED: SHIFT_EVENTS.CASH_DRAWER_CLOSED,
  SHIFT_CASH_ADDED: SHIFT_EVENTS.CASH_ADDED,
  SHIFT_CASH_REMOVED: SHIFT_EVENTS.CASH_REMOVED,
  SHIFT_DECLARED: SHIFT_EVENTS.DECLARED,

  // Product
  PRODUCT_CREATED: PRODUCT_EVENTS.CREATED,
  PRODUCT_UPDATED: PRODUCT_EVENTS.UPDATED,
  PRODUCT_DELETED: PRODUCT_EVENTS.DELETED,
  PRODUCT_PRICE_CHANGED: PRODUCT_EVENTS.PRICE_CHANGED,
  PRODUCT_AVAILABILITY_CHANGED: PRODUCT_EVENTS.AVAILABILITY_CHANGED,
  PRODUCT_CATEGORY_CHANGED: PRODUCT_EVENTS.CATEGORY_CHANGED,

  // Category
  CATEGORY_CREATED: CATEGORY_EVENTS.CREATED,
  CATEGORY_UPDATED: CATEGORY_EVENTS.UPDATED,
  CATEGORY_DELETED: CATEGORY_EVENTS.DELETED,
  CATEGORY_REORDERED: CATEGORY_EVENTS.REORDERED,

  // Customer
  CUSTOMER_CREATED: CUSTOMER_EVENTS.CREATED,
  CUSTOMER_UPDATED: CUSTOMER_EVENTS.UPDATED,
  CUSTOMER_DELETED: CUSTOMER_EVENTS.DELETED,
  CUSTOMER_LOYALTY_POINTS_ADDED: CUSTOMER_EVENTS.LOYALTY_POINTS_ADDED,
  CUSTOMER_LOYALTY_POINTS_REDEEMED: CUSTOMER_EVENTS.LOYALTY_POINTS_REDEEMED,

  // Reservation
  RESERVATION_CREATED: RESERVATION_EVENTS.CREATED,
  RESERVATION_CONFIRMED: RESERVATION_EVENTS.CONFIRMED,
  RESERVATION_CANCELLED: RESERVATION_EVENTS.CANCELLED,
  RESERVATION_COMPLETED: RESERVATION_EVENTS.COMPLETED,
  RESERVATION_NO_SHOW: RESERVATION_EVENTS.NO_SHOW,
  RESERVATION_MODIFIED: RESERVATION_EVENTS.MODIFIED,

  // Inventory
  INVENTORY_STOCK_UPDATED: INVENTORY_EVENTS.STOCK_UPDATED,
  INVENTORY_STOCK_ADJUSTED: INVENTORY_EVENTS.STOCK_ADJUSTED,
  INVENTORY_LOW_STOCK_ALERT: INVENTORY_EVENTS.LOW_STOCK_ALERT,
  INVENTORY_OUT_OF_STOCK: INVENTORY_EVENTS.OUT_OF_STOCK,
} as const;

/**
 * The nine event groups, keyed by the `entity` prefix their members must use.
 *
 * Exported so consumers (and the contract tests) can iterate the taxonomy
 * without hard-coding nine imports, and so the entity-prefix invariant is
 * checkable: every value in `ORDER_EVENTS` must start `order.`, and so on.
 */
export const EVENT_GROUPS = {
  order: ORDER_EVENTS,
  payment: PAYMENT_EVENTS,
  table: TABLE_EVENTS,
  shift: SHIFT_EVENTS,
  product: PRODUCT_EVENTS,
  category: CATEGORY_EVENTS,
  customer: CUSTOMER_EVENTS,
  reservation: RESERVATION_EVENTS,
  inventory: INVENTORY_EVENTS,
} as const;
