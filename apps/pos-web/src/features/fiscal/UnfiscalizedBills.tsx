import { useCallback, useEffect, useRef, useState } from 'react';
import { TouchButton } from '@/components';
import { gatewayClient } from '@/api/gatewayClient';
import {
  issueFiscalInvoice,
  listUnfiscalizedBills,
  type UnfiscalizedBill,
} from '@/services/fiscal';
import { toFiscalPayments } from '@/features/payment/paymentMath';
import type { PaymentSummary } from '@/features/payment/usePaymentSummary';
import { config } from '@/utils/config';
import { extractErrorMessage } from '@/utils/errors';
import { formatMinor } from '@/utils/money';
import { getActiveTenantId } from '@/utils/tenant';

interface Props {
  locationId: string | null;
  currency: string;
  employeeId: string | undefined;
}

type RowState =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'refused'; message: string }
  // The request may have reached the gateway: no second try until the list is read again.
  | { kind: 'unknown' };

interface LocalOrder {
  items?: Array<{
    productName: string;
    quantity: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
    status: string;
  }>;
}

/** SQLite writes 'YYYY-MM-DD HH:MM:SS' in UTC; an ISO string passes through. */
function closedAtText(value: string): string {
  const iso = /Z|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(' ', 'T') + 'Z';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('sr-RS');
}

const hasResponse = (error: unknown) =>
  typeof (error as { response?: { status?: unknown } } | null)?.response?.status === 'number';
const statusOf = (error: unknown): number =>
  (error as { response: { status: number } }).response.status;

/**
 * Real bills the till closed whose fiscal receipt was never issued (a crash or power-off between the
 * payment and the receipt). Each has its own "Fiskalizuj" button: nothing is sent by itself, and a
 * second tap while one is under way, or after an answer that may have been lost, sends nothing.
 */
export function UnfiscalizedBills({ locationId, currency, employeeId }: Props) {
  const [bills, setBills] = useState<UnfiscalizedBill[] | null>(null);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [done, setDone] = useState<string | null>(null);
  // A ref, not state: two taps in one frame both see the same state, but only one sees the ref.
  const inFlight = useRef(new Set<string>());

  const load = useCallback(async () => {
    setBills(await listUnfiscalizedBills());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const setRow = (orderId: string, state: RowState) => setRows((r) => ({ ...r, [orderId]: state }));

  async function fiscalize(bill: UnfiscalizedBill) {
    if (!locationId || inFlight.current.has(bill.orderId)) return;
    inFlight.current.add(bill.orderId);
    setRow(bill.orderId, { kind: 'busy' });
    setDone(null);
    try {
      // The bill and its payments come from the gateway: the till keeps neither after closing.
      let order: LocalOrder;
      let summary: PaymentSummary;
      try {
        [order, summary] = await Promise.all([
          gatewayClient.get<LocalOrder>(`/orders/${bill.orderId}/local`),
          gatewayClient.get<PaymentSummary>(`/orders/${bill.orderId}/payments`),
        ]);
      } catch {
        // Nothing was sent yet, so a plain retry is safe.
        setRow(bill.orderId, {
          kind: 'refused',
          message: 'Račun trenutno nije moguće učitati. Nije fiskalizovan.',
        });
        return;
      }
      const lines = (order?.items ?? []).filter((item) => item.status !== 'voided');
      const linesMinor = lines.reduce((sum, item) => sum + item.lineTotalMinor, 0);
      if (lines.length === 0 || linesMinor !== summary.totalMinor || !summary.closed) {
        setRow(bill.orderId, {
          kind: 'refused',
          message: 'Stavke i uplate računa se ne slažu. Račun nije fiskalizovan.',
        });
        return;
      }
      await issueFiscalInvoice({
        tenantId: getActiveTenantId(),
        locationId,
        orderId: bill.orderId,
        totalAmountMinor: summary.totalMinor,
        items: lines.map((item) => ({
          name: item.productName,
          taxLabel: config.fiscal.defaultTaxLabel,
          totalAmountMinor: item.lineTotalMinor,
          unitPriceMinor: item.unitPriceMinor,
          quantity: item.quantity,
        })),
        payments: toFiscalPayments(summary.payments),
        cashier: employeeId,
      });
      // Accepted (issued, or waiting for the PFR): the gateway lists it no more.
      setBills((list) => (list ?? []).filter((b) => b.orderId !== bill.orderId));
      setDone('Fiskalizacija je poslata. Ako PFR čeka, račun će biti izdat čim proradi.');
      setRow(bill.orderId, { kind: 'idle' });
    } catch (error) {
      // No answer or a server error: the receipt may exist. Sending again is how a second one would
      // be made, so the row waits for a fresh read of the list.
      if (!hasResponse(error) || statusOf(error) >= 500) {
        setRow(bill.orderId, { kind: 'unknown' });
      } else {
        setRow(bill.orderId, {
          kind: 'refused',
          message: `Račun nije fiskalizovan: ${extractErrorMessage(error)}`,
        });
      }
    } finally {
      inFlight.current.delete(bill.orderId);
    }
  }

  if (!bills || bills.length === 0) {
    return done ? (
      <div className="banner banner--info" role="status">
        {done}
      </div>
    ) : null;
  }

  return (
    <section className="banner banner--warning" aria-label="Računi bez fiskalnog računa">
      <p>
        {bills.length === 1
          ? 'Jedan zatvoren račun nema fiskalni račun.'
          : `${bills.length} zatvorenih računa nema fiskalni račun.`}{' '}
        Fiskalizujte ih ručno, jedan po jedan.
      </p>
      {done && <p role="status">{done}</p>}
      <ul className="fiscal-doc-list">
        {bills.map((bill) => {
          const row = rows[bill.orderId] ?? { kind: 'idle' };
          return (
            <li key={bill.orderId} className="fiscal-doc-row">
              <span>
                Račun od {closedAtText(bill.closedAt)} · {formatMinor(bill.totalMinor, currency)}
              </span>
              {row.kind === 'unknown' ? (
                <>
                  <span role="alert">
                    Nema odgovora: račun je možda izdat. Osvežite listu pre ponovnog pokušaja.
                  </span>
                  <TouchButton variant="secondary" size="sm" onClick={() => void load()}>
                    Osveži
                  </TouchButton>
                </>
              ) : (
                <>
                  {row.kind === 'refused' && <span role="alert">{row.message}</span>}
                  <TouchButton
                    variant="primary"
                    size="sm"
                    disabled={row.kind === 'busy' || !locationId}
                    onClick={() => void fiscalize(bill)}
                  >
                    {row.kind === 'busy' ? 'Fiskalizacija…' : 'Fiskalizuj'}
                  </TouchButton>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
