import { useEffect, useState } from 'react';
import { Logo } from '@/components';
import {
  subscribeToCustomerDisplay,
  type CustomerDisplaySnapshot,
} from '@/utils/customerDisplayChannel';
import { formatMinor } from '@/utils/money';

/**
 * Second-screen view for the guest, opened as its own browser window/tab on the same terminal
 * (extended second monitor is the intended hardware) -- see utils/customerDisplayChannel.ts for
 * why this is a same-origin BroadcastChannel receiver rather than anything networked. Outside
 * every guard: it makes no API calls and carries no device/employee credential, so there is
 * nothing for PairingGuard/AuthGuard to protect here.
 */
export function CustomerDisplayPage() {
  const [snapshot, setSnapshot] = useState<CustomerDisplaySnapshot | null>(null);

  useEffect(() => subscribeToCustomerDisplay(setSnapshot), []);

  const hasOrder = !!snapshot && snapshot.items.length > 0;

  return (
    <div className="customer-display">
      {hasOrder ? (
        <div className="customer-display-order">
          <div className="customer-display-header">
            <Logo wordmark={false} />
            {snapshot.tableLabel && (
              <span className="customer-display-table">{snapshot.tableLabel}</span>
            )}
          </div>

          <ul className="customer-display-items">
            {snapshot.items.map((item) => (
              <li key={item.id} className="customer-display-item">
                <span className="customer-display-item-name">
                  {item.quantity}× {item.productName}
                </span>
                <span className="customer-display-item-price">
                  {formatMinor(item.lineTotalMinor, snapshot.currency)}
                </span>
              </li>
            ))}
          </ul>

          <div className="customer-display-total">
            <span>Ukupno</span>
            <span>{formatMinor(snapshot.totalMinor, snapshot.currency)}</span>
          </div>
        </div>
      ) : (
        <div className="customer-display-idle">
          <Logo wordmark={false} />
          <h1>Dobrodošli!</h1>
          <p>Vaša narudžbina će se prikazati ovde.</p>
        </div>
      )}
    </div>
  );
}
