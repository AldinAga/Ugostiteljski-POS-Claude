import { Link, useLocation } from 'react-router-dom';
import { useAuthStore, useCartStore } from '@/stores';
import { useUnfiscalizedStore, type UnfiscalizedSale } from '@/stores/unfiscalized';
import { formatMinor } from '@/utils/money';
import { getActiveTenantId } from '@/utils/tenant';

/** "Sto 7, 1.200,00 RSD, 14:32": whatever of it is known, so the cashier can find the sale. */
function describe(sale: UnfiscalizedSale): string {
  const parts: string[] = [];
  if (sale.tableLabel) parts.push(sale.tableLabel);
  if (typeof sale.totalMinor === 'number' && sale.currency) {
    parts.push(formatMinor(sale.totalMinor, sale.currency));
  }
  const at = sale.at ? new Date(sale.at) : null;
  if (at && !Number.isNaN(at.getTime())) {
    parts.push(at.toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' }));
  }
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

// Screens that show a sale's own fiscal state (payment) or face a guest / nobody (customer display,
// pairing, login) never carry this warning.
const HIDDEN_ON = ['/customer-display', '/pairing', '/login', '/payment'];

/**
 * Warns about a paid sale that has no confirmed fiscal receipt after the payment screen was left.
 * Dismissed one by one, only by an explicit tap: it must not time out, the receipt is a legal duty.
 * Shown only to a signed-in cashier of the same tenant (and, when known, the same location) as the
 * sale: the list lives in the browser and outlasts a shift or a re-pairing.
 */
export function UnfiscalizedSaleBanner() {
  const sales = useUnfiscalizedStore((s) => s.sales);
  const dismiss = useUnfiscalizedStore((s) => s.dismiss);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const locationId = useCartStore((s) => s.locationId);
  const { pathname } = useLocation();
  if (!isAuthenticated || HIDDEN_ON.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return null;
  }
  const tenantId = getActiveTenantId();
  const mine = sales.filter(
    (s) =>
      (!s.tenantId || s.tenantId === tenantId) &&
      (!s.locationId || !locationId || s.locationId === locationId)
  );
  if (mine.length === 0) return null;
  return (
    <div className="banner banner--error" role="alert">
      {mine.map((sale) => (
        <div key={sale.orderId}>
          <span>
            Plaćena prodaja{describe(sale)} nema potvrđen fiskalni račun. {sale.message}{' '}
            <Link to="/fiscal">Proverite „Nedavni računi“</Link> pre nego što je ponovite.
          </span>{' '}
          <button type="button" onClick={() => dismiss(sale.orderId)}>
            Razumem
          </button>
        </div>
      ))}
    </div>
  );
}
