import { Link, useLocation } from 'react-router-dom';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';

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
            Plaćena prodaja nema potvrđen fiskalni račun. {sale.message}{' '}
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
