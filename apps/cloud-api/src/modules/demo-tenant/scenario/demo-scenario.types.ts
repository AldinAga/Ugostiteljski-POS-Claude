import type { OrderTotals } from '../../orders/order-pricing';

/**
 * The demo scenario as plain data. Every cross-reference is a local string key,
 * never a UUID: the same scenario is written into many tenants (and rewritten on
 * every reset), and primary keys are global, so the writer mints the UUIDs.
 */
export interface DemoTaxProfile {
  key: string;
  code: string;
  name: string;
  rateBps: number;
  rateType: 'standard' | 'reduced';
  isDefault: boolean;
}
export interface DemoCategory {
  key: string;
  code: string;
  name: string;
  displayOrder: number;
  color: string;
  icon: string;
}
export interface DemoModifier {
  key: string;
  name: string;
  priceDeltaMinor: number;
  isDefault: boolean;
  displayOrder: number;
}
export interface DemoModifierGroup {
  key: string;
  code: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  isRequired: boolean;
  displayOrder: number;
  modifiers: DemoModifier[];
}
export interface DemoVariant {
  key: string;
  name: string;
  sku: string;
  priceDeltaMinor: number;
  isDefault: boolean;
  displayOrder: number;
}
export interface DemoProduct {
  key: string;
  sku: string;
  name: string;
  categoryKey: string;
  taxKey: string;
  basePriceMinor: number;
  kitchenStation: 'Kitchen' | 'Beverages' | 'Pastry';
  preparationMinutes: number;
  allergens: string[];
  tags: string[];
  displayOrder: number;
  modifierGroupKeys: string[];
  variants: DemoVariant[];
  /** Origin-relative photo URL (database/menu-images.ts); null when the product has none. */
  imageUrl: string | null;
}
export interface DemoPaymentMethod {
  key: 'CASH' | 'CARD' | 'VOUCHER';
  name: string;
  type: 'cash' | 'card' | 'voucher';
  requiresReference: boolean;
  displayOrder: number;
}
export interface DemoRole {
  key: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: string[];
}
export interface DemoEmployee {
  key: string;
  code: string;
  firstName: string;
  lastName: string;
  email: string;
  roleKey: string;
  pin: string;
  hasPassword: boolean;
}
export interface DemoStation {
  key: 'Kitchen' | 'Beverages' | 'Pastry';
  code: string;
  name: string;
  displayOrder: number;
  settings: Record<string, unknown>;
}
export interface DemoTable {
  key: string;
  number: number;
  capacity: number;
  position: { x: number; y: number };
}
export interface DemoArea {
  key: string;
  code: string;
  name: string;
  type: 'dining_room' | 'terrace' | 'bar';
  displayOrder: number;
  tables: DemoTable[];
}

export interface DemoOrderItemModifier {
  groupKey: string;
  modifierKey: string;
  name: string;
  priceDeltaMinor: number;
}
export interface DemoOrderItem {
  key: string;
  productKey: string;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  taxRateBps: number;
  modifiers: DemoOrderItemModifier[];
  note: string | null;
  kitchenStation: DemoProduct['kitchenStation'];
  status: 'sent' | 'served';
  totals: OrderTotals;
}
export interface DemoPayment {
  method: 'CASH' | 'CARD';
  amountMinor: number;
  capturedAt: Date;
  cashSessionKey: string | null;
  reference: string | null;
}
export type DemoBand = 'breakfast' | 'lunch' | 'dinner' | 'open';
export interface DemoOrder {
  key: string;
  orderNumber: number;
  tableKey: string | null;
  employeeKey: string;
  status: 'closed' | 'sent';
  band: DemoBand;
  guestCount: number;
  openedAt: Date;
  closedAt: Date | null;
  items: DemoOrderItem[];
  totals: OrderTotals;
  payments: DemoPayment[];
}
/** One payment of a bill split by items: what it pays, line by line (integer minor units). */
export interface DemoSplitShare {
  method: 'CASH' | 'CARD';
  reference: string | null;
  allocations: Array<{ itemKey: string; amountMinor: number }>;
}
/**
 * A bill that is paid by several guests, each for their own lines. It is deliberately NOT in
 * `orders`: the writer inserts the order unpaid and settles it through PaymentService, so the
 * allocations come from the same code the till uses, never from a direct insert.
 */
export interface DemoSplitBill {
  order: DemoOrder;
  shares: DemoSplitShare[];
}
export interface DemoCashSession {
  key: string;
  employeeKey: string;
  status: 'closed' | 'open';
  openingFloatMinor: number;
  openedAt: Date;
  closedAt: Date | null;
  expectedCashMinor: number | null;
  closingCountMinor: number | null;
  varianceMinor: number | null;
  note: string;
}
export interface DemoProductionTicket {
  key: string;
  orderKey: string;
  stationKey: 'Kitchen';
  status: 'queued' | 'preparing' | 'ready';
  sentAt: Date;
  firstStartedAt: Date | null;
  readyAt: Date | null;
  itemKeys: string[];
}
export interface DemoGuestRequest {
  tableKey: string;
  type: 'request_bill';
  createdAt: Date;
}
export interface DemoInventoryItem {
  key: string;
  sku: string;
  name: string;
  unitCode: string;
  category: string;
  reorderLevel: number;
  onHand: number;
  costMinor: number;
}
export interface DemoInventory {
  warehouse: { code: string; name: string };
  units: Array<{
    code: string;
    name: string;
    abbreviation: string;
    type: 'count' | 'weight' | 'volume';
  }>;
  items: DemoInventoryItem[];
}

export interface DemoScenario {
  seedVersion: number;
  businessDate: string;
  generatedAt: Date;
  taxProfiles: DemoTaxProfile[];
  categories: DemoCategory[];
  modifierGroups: DemoModifierGroup[];
  products: DemoProduct[];
  paymentMethods: DemoPaymentMethod[];
  roles: DemoRole[];
  employees: DemoEmployee[];
  stations: DemoStation[];
  areas: DemoArea[];
  orders: DemoOrder[];
  splitBill: DemoSplitBill;
  cashSessions: DemoCashSession[];
  productionTickets: DemoProductionTicket[];
  guestRequests: DemoGuestRequest[];
  inventory: DemoInventory;
}
