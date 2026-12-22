import { Link, useLocation } from 'react-router-dom';
import { useUnfiscalizedStore, type UnfiscalizedSale } from '@/stores/unfiscalized';
import { formatMinor } from '@/utils/money';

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

/**
 * Warns about a paid sale that has no confirmed fiscal receipt after the payment screen was left.
 * Dismissed one by one, only by an explicit tap: it must not time out, the receipt is a legal duty.
 * Not shown on the guest-facing second screen.
 */
export function UnfiscalizedSaleBanner() {
  const sales = useUnfiscalizedStore((s) => s.sales);
  const dismiss = useUnfiscalizedStore((s) => s.dismiss);
  const { pathname } = useLocation();
  if (sales.length === 0 || pathname === '/customer-display') return null;
  return (
    <div className="banner banner--error" role="alert">
      {sales.map((sale) => (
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
