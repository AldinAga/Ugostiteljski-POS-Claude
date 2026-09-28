import { formatCurrency, formatMinor, formatMinorExact } from './index';

/**
 * Owner-facing names and icons for notification event codes. The raw code
 * (cash.difference_above_limit) is an engine identifier, never copy — the
 * card showed it verbatim before. Codes mirror
 * apps/cloud-api/src/modules/notifications/notification-rule-engine.service.ts.
 */
export interface EventMeta {
  label: string;
  /** Ionicons glyph name. */
  icon: string;
}

const EVENT_META: Record<string, EventMeta> = {
  'sales.revenue_above_threshold': { label: 'Promet iznad praga', icon: 'trending-up-outline' },
  'sales.revenue_below_threshold': { label: 'Promet ispod praga', icon: 'trending-down-outline' },
  'sales.daily_summary': { label: 'Dnevni promet', icon: 'stats-chart-outline' },
  'inventory.low_stock': { label: 'Niske zalihe', icon: 'cube-outline' },
  'inventory.out_of_stock': { label: 'Artikal nema na stanju', icon: 'cube-outline' },
  'inventory.negative_stock': { label: 'Negativno stanje zaliha', icon: 'alert-circle-outline' },
  'procurement.po_awaiting_receipt': { label: 'Nabavka čeka prijem', icon: 'cart-outline' },
  'procurement.partial_receipt': { label: 'Delimičan prijem robe', icon: 'cart-outline' },
  'procurement.receipt_completed': { label: 'Prijem robe završen', icon: 'checkmark-done-outline' },
  'kds.ticket_late': { label: 'Kašnjenje u kuhinji', icon: 'time-outline' },
  'kds.ticket_critical': { label: 'Kritično kašnjenje u kuhinji', icon: 'flame-outline' },
  'kds.station_offline': { label: 'Kuhinjski ekran van mreže', icon: 'tv-outline' },
  'cash.difference_above_limit': { label: 'Razlika u kasi', icon: 'cash-outline' },
  'cash.shift_not_closed': { label: 'Smena nije zatvorena', icon: 'lock-open-outline' },
  'work_shift.opened': { label: 'Smena otvorena', icon: 'log-in-outline' },
  'work_shift.closed': { label: 'Smena zatvorena', icon: 'log-out-outline' },
  'fiscalization.provider_offline': { label: 'Fiskalizacija nedostupna', icon: 'receipt-outline' },
  'fiscalization.pfr_unavailable': { label: 'PFR nedostupan', icon: 'receipt-outline' },
  'fiscalization.reconciliation_required': {
    label: 'Potrebno usklađivanje računa',
    icon: 'receipt-outline',
  },
  'fiscalization.error': { label: 'Greška fiskalizacije', icon: 'receipt-outline' },
  'fiscalization.certificate_expiring': {
    label: 'Sertifikat uskoro ističe',
    icon: 'shield-outline',
  },
  'infrastructure.site_gateway_offline': {
    label: 'Lokalni server van mreže',
    icon: 'server-outline',
  },
  'infrastructure.pos_device_offline': { label: 'Kasa van mreže', icon: 'phone-portrait-outline' },
  'infrastructure.kds_device_offline': { label: 'Kuhinjski ekran van mreže', icon: 'tv-outline' },
  'infrastructure.printer_offline': { label: 'Štampač van mreže', icon: 'print-outline' },
  'subscription.expiring': { label: 'Pretplata uskoro ističe', icon: 'card-outline' },
  'subscription.expired': { label: 'Pretplata je istekla', icon: 'card-outline' },
  'subscription.suspended': { label: 'Pretplata je suspendovana', icon: 'card-outline' },
  'subscription.entitlement_changed': { label: 'Promena paketa', icon: 'card-outline' },
  'guest.request_created': { label: 'Zahtev gosta', icon: 'hand-left-outline' },
};

const FALLBACK: EventMeta = { label: 'Obaveštenje', icon: 'notifications-outline' };

export function eventMeta(eventType: string | null | undefined): EventMeta {
  return (eventType && EVENT_META[eventType]) || FALLBACK;
}

/** Serbian plural: 1/21 porudžbina, 2–4 porudžbine, 5–20 porudžbina. */
const ordersWord = (n: number) => {
  const mod10 = n % 10;
  const mod100 = n % 100;
  return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? 'porudžbine' : 'porudžbina';
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Body text for the card. Where the payload carries the numbers, the body is
 * rebuilt from them so money is formatted (the server body interpolated raw
 * minor units: "Prebrojano 1985000"). Anything else falls back to the stored
 * body unchanged.
 */
export function alertBody(item: {
  eventType: string;
  body: string | null;
  payload: Record<string, unknown> | null;
}): string | null {
  const p = item.payload ?? {};
  if (item.eventType === 'cash.difference_above_limit') {
    const counted = num(p.closingCountMinor);
    const expected = num(p.expectedCashMinor);
    const variance = num(p.varianceMinor);
    if (counted !== null && expected !== null && variance !== null) {
      const kind = variance < 0 ? 'Manjak' : 'Višak';
      return `${kind} ${formatMinorExact(Math.abs(variance))}. Prebrojano ${formatMinorExact(counted)}, očekivano ${formatMinorExact(expected)}.`;
    }
  }
  if (item.eventType === 'sales.daily_summary') {
    const orders = num(p.orders);
    // Prefer the integer `revenueMinor` (the *Minor convention used
    // everywhere else); fall back to the older major-unit float `revenue`
    // for events raised before revenueMinor was added to the payload — see
    // apps/cloud-api/src/modules/owner/owner-digest.service.ts.
    const revenueMinor = num(p.revenueMinor);
    if (revenueMinor !== null && orders !== null) {
      return `Promet: ${formatMinor(revenueMinor)} · ${orders} ${ordersWord(orders)}`;
    }
    const revenue = num(p.revenue);
    if (revenue !== null && orders !== null) {
      return `Promet: ${formatCurrency(revenue)} · ${orders} ${ordersWord(orders)}`;
    }
  }
  return item.body;
}
