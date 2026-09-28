import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, NumericKeypad, TouchButton } from '@/components';
import { DemoChip } from '@/components/DemoChip';
import { gatewayClient } from '@/api/gatewayClient';
import { config } from '@/utils/config';
import { extractErrorMessage } from '@/utils/errors';
import { newIdempotencyKey } from '@/utils/idempotency';
import { formatMinor } from '@/utils/money';
import { useAuthStore, useCartStore } from '@/stores';
import {
  issueFiscalInvoice,
  getFiscalComplianceMode,
  type FiscalComplianceMode,
} from '@/services/fiscal';
import {
  resolveFiscalUiOutcome,
  resolveFiscalUiOutcomeForError,
} from '@/services/fiscalComplianceUi';
import { printReceipt } from '@/services/print';

const MAX_CASH_DIGITS = 9; // caps entry well above any realistic bill total
const FISCAL_RESULT_AUTO_CONTINUE_MS = 8000; // auto-advance so a busy cashier is never stuck here

interface FiscalResultBanner {
  variant: 'success' | 'warning' | 'error';
  message: string;
  invoiceNumber?: string | null;
  verificationUrl?: string | null;
}

export function PaymentPage() {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const { orderId, locationId, items, totalMinor, currency, reset } = useCartStore();

  const [digits, setDigits] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fiscalResult, setFiscalResult] = useState<FiscalResultBanner | null>(null);
  const [printStatus, setPrintStatus] = useState<'queued' | 'unavailable' | null>(null);
  // True only when fiscal_compliance_mode = 'required' at this location AND fiscal issuance
  // has genuinely (terminally) failed. Payment already succeeded and stays captured — Payment
  // and Fiscalization remain separate aggregate states — but the UI must make this an
  // unmistakable compliance problem requiring an explicit manual retry or supervisor action,
  // never an auto-dismissing banner. See docs/superpowers/specs/2026-08-17-fiscalization-
  // design.md and Phase 5 spec §6/16/86/113/147-148 (fiscal_compliance_mode).
  const [fiscalBlocked, setFiscalBlocked] = useState(false);
  const [isRetryingFiscal, setIsRetryingFiscal] = useState(false);
  // Fail-closed until the gateway answers. The previous 'optional' seed meant a payment taken
  // before the lookup resolved (or with the lookup still in flight) was judged under the
  // permissive rule by default — the same client-side fail-open getFiscalComplianceMode had.
  const complianceModeRef = useRef<FiscalComplianceMode>('required');
  const autoContinueTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (autoContinueTimer.current) clearTimeout(autoContinueTimer.current);
    };
  }, []);

  // Fetch the location's fiscal compliance mode up front so a payment-time fiscal failure can
  // be judged correctly. The fetch never blocks the payment flow; when it cannot produce an
  // answer it resolves to 'required' rather than 'optional' — see the long note on the
  // `catch` branch in services/fiscal.ts for why, and what that costs.
  useEffect(() => {
    if (!locationId) return;
    let cancelled = false;
    getFiscalComplianceMode(config.tenant.defaultTenantId, locationId).then((mode) => {
      if (!cancelled) complianceModeRef.current = mode;
    });
    return () => {
      cancelled = true;
    };
  }, [locationId]);

  const tenderedMinor = digits === '' ? 0 : Number(digits);
  const changeMinor = tenderedMinor - totalMinor;
  const canPay =
    !isSubmitting && orderId && locationId && tenderedMinor >= totalMinor && totalMinor > 0;

  if (!orderId || !locationId) {
    return (
      <div className="payment-page">
        <div className="banner banner--error">Nema aktivne narudžbe za naplatu.</div>
        <TouchButton variant="secondary" size="lg" onClick={() => navigate('/orders')}>
          Nazad na narudžbu
        </TouchButton>
      </div>
    );
  }

  function handleContinue() {
    if (autoContinueTimer.current) clearTimeout(autoContinueTimer.current);
    reset();
    // reset() clears tableId (the table's order is closed and paid) -- back to table
    // selection for the next party, not to an /orders screen TableGuard would immediately
    // bounce out of.
    navigate('/tables', { replace: true });
  }

  /**
   * Attempts to issue the fiscal invoice for the given order and applies the fail-closed
   * compliance signal. Returns true when the UI must block (fiscal_compliance_mode = 'required'
   * and issuance genuinely/terminally failed or the call itself blew up), in which case the
   * caller must NOT start the auto-continue timer.
   */
  async function attemptFiscalIssuance(
    orderIdArg: string,
    locationIdArg: string,
    cashierId: string
  ): Promise<boolean> {
    const mode = complianceModeRef.current;
    let outcome;
    try {
      const document = await issueFiscalInvoice({
        tenantId: config.tenant.defaultTenantId,
        locationId: locationIdArg,
        orderId: orderIdArg,
        totalAmountMinor: totalMinor,
        items: items.map((item) => ({
          name: item.productName,
          // Placeholder: the catalog has no real per-product tax-category
          // field yet (real Serbian tax-category assignment is done
          // per-business by the tax admin), so every item gets the same
          // configurable default label for now.
          taxLabel: config.fiscal.defaultTaxLabel,
          totalAmountMinor: item.lineTotalMinor,
          unitPriceMinor: item.unitPriceMinor,
          quantity: item.quantity,
        })),
        payments: [{ amountMinor: totalMinor, paymentType: 'Cash' }],
        cashier: cashierId,
      });
      outcome = resolveFiscalUiOutcome(mode, document);
    } catch {
      outcome = resolveFiscalUiOutcomeForError(mode);
    }

    setFiscalResult({
      variant:
        outcome.kind === 'success' ? 'success' : outcome.kind === 'blocked' ? 'error' : 'warning',
      message: outcome.message,
      invoiceNumber: outcome.kind === 'success' ? outcome.invoiceNumber : undefined,
      verificationUrl: outcome.kind === 'success' ? outcome.verificationUrl : undefined,
    });
    setFiscalBlocked(outcome.blocked);
    return outcome.blocked;
  }

  async function handleRetryFiscal() {
    if (!user || !orderId || !locationId || isRetryingFiscal) return;
    setIsRetryingFiscal(true);
    try {
      const blocked = await attemptFiscalIssuance(orderId, locationId, user.id);
      if (!blocked) {
        autoContinueTimer.current = setTimeout(handleContinue, FISCAL_RESULT_AUTO_CONTINUE_MS);
      }
    } finally {
      setIsRetryingFiscal(false);
    }
  }

  async function handlePay() {
    if (!canPay || !user || !orderId || !locationId) return;
    // Disable immediately (isSubmitting flips synchronously before the
    // network call resolves) so a double-tap can never fire two capture
    // requests — the Idempotency-Key header covers the network-retry case,
    // this covers the UI-level double-click case.
    setIsSubmitting(true);
    setError(null);
    setPrintStatus(null);
    setFiscalBlocked(false);
    try {
      // Cash payment capture goes through the Site Gateway (offline slice 3 — see
      // docs/superpowers/specs/2026-08-18-offline-order-creation.md "Offline payment capture"),
      // the same local-first pattern already used by ensureOrder/addProduct/sendToKitchen in
      // cart.ts: the gateway writes a local_payments row + an outbox event in one transaction
      // and the existing OutboxWorker delivers it to cloud-api once WAN is back. `id` is a
      // client-generated UUID -- the durable payment identity, reused verbatim as the real
      // cloud-api `payments.id` once synced -- so a retried POST (or a redelivered sync event)
      // is a no-op rather than a double capture. This page only ever submits cash (see the
      // NumericKeypad UI above), which is exactly the scope offline recording supports; card/
      // terminal payments would need a live connection and are deliberately not handled here.
      await gatewayClient.post(`/orders/${orderId}/payments`, {
        id: newIdempotencyKey(),
        methodType: 'cash',
        amountMinor: totalMinor,
        currency,
        employeeId: user.id,
      });
    } catch (err) {
      setError(extractErrorMessage(err, 'Naplata nije uspela. Pokušajte ponovo.'));
      setIsSubmitting(false);
      return;
    }

    // Payment is already captured at this point — everything below is
    // best-effort. Fiscal issuance runs in its own try/catch, entirely
    // separate from the payment try/catch above, and must never block or
    // roll back the completed payment. We hold the reset()/navigate() that
    // used to fire immediately after payment just long enough to show the
    // cashier the invoice number (or a clear "will retry later" notice)
    // before moving on to the next order.
    const blocked = await attemptFiscalIssuance(orderId, locationId, user.id);

    // Printing is a third independent best-effort side effect, in its own try/catch —
    // it must never block or roll back the payment (already captured above) or interact
    // with fiscal issuance (handled above, also independently). The site-gateway print
    // queue owns retry/backoff asynchronously, so there's nothing to await beyond the
    // initial enqueue — a lightweight status line is enough, no blocking UI.
    try {
      await printReceipt({
        tenantId: config.tenant.defaultTenantId,
        locationId,
        orderId,
        items: items.map((item) => ({
          name: item.productName,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
          lineTotalMinor: item.lineTotalMinor,
        })),
        totalMinor,
        currency,
        tenderedMinor,
        changeMinor: Math.max(changeMinor, 0),
        cashier: user.id,
        requestedBy: user.id,
      });
      setPrintStatus('queued');
    } catch {
      setPrintStatus('unavailable');
    }

    // A REQUIRED-mode terminal fiscal failure must not silently auto-continue — the cashier
    // has to take an explicit action (manual retry or supervisor override) instead.
    if (!blocked) {
      autoContinueTimer.current = setTimeout(handleContinue, FISCAL_RESULT_AUTO_CONTINUE_MS);
    }
  }

  return (
    <div className="payment-page">
      <header className="pos-header">
        <div className="pos-header-brand">
          <Logo wordmark={false} />
          <h1 className="gradient-heading">Naplata</h1>
          <DemoChip />
        </div>
        <TouchButton
          variant="secondary"
          size="sm"
          onClick={() => navigate('/orders')}
          disabled={isSubmitting || !!fiscalResult}
        >
          Nazad
        </TouchButton>
      </header>

      {error && (
        <div className="banner banner--error" role="alert">
          {error}
        </div>
      )}

      <div className="payment-card">
        <div className="payment-row">
          <span>Za naplatu</span>
          <span>{formatMinor(totalMinor, currency)}</span>
        </div>
        <div className="payment-row payment-row--tendered">
          <span>Primljeno (gotovina)</span>
          <span>{formatMinor(tenderedMinor, currency)}</span>
        </div>
        <div className="payment-row payment-row--change">
          <span>Kusur</span>
          <span>{formatMinor(Math.max(changeMinor, 0), currency)}</span>
        </div>
      </div>

      {fiscalResult ? (
        <div className="fiscal-result">
          <div
            className={`banner banner--${fiscalResult.variant === 'success' ? 'success' : fiscalResult.variant === 'error' ? 'error' : 'warning'}`}
            role="status"
          >
            <span>
              {fiscalResult.message}
              {fiscalResult.invoiceNumber ? ` Broj računa: ${fiscalResult.invoiceNumber}.` : ''}
            </span>
          </div>
          {fiscalResult.verificationUrl && (
            <div className="fiscal-result__detail">{fiscalResult.verificationUrl}</div>
          )}
          {printStatus === 'queued' && (
            <div className="fiscal-result__detail">🖶 Račun poslat na štampu</div>
          )}
          {printStatus === 'unavailable' && (
            <div className="fiscal-result__detail">🖶 Štampanje računa trenutno nije dostupno</div>
          )}
          {fiscalBlocked ? (
            // fiscal_compliance_mode = 'required' + terminal fiscal failure: no auto-continue,
            // no soft-dismiss banner — an explicit action is mandatory (manual retry, or a
            // supervisor override of the already-captured-but-unfiscalized sale).
            <div className="fiscal-result__blocked" role="alert">
              <TouchButton
                variant="danger"
                size="xl"
                fullWidth
                onClick={handleRetryFiscal}
                disabled={isRetryingFiscal}
              >
                {isRetryingFiscal
                  ? 'Ponovni pokušaj fiskalizacije…'
                  : 'Pokušaj ponovo (fiskalizacija)'}
              </TouchButton>
              <TouchButton variant="secondary" size="lg" fullWidth onClick={handleContinue}>
                Nastavi bez fiskalizacije (supervizor)
              </TouchButton>
            </div>
          ) : (
            <TouchButton variant="success" size="xl" fullWidth onClick={handleContinue}>
              Nastavi
            </TouchButton>
          )}
        </div>
      ) : (
        <div className="payment-actions">
          <NumericKeypad
            disabled={isSubmitting}
            onDigit={(digit) =>
              setDigits((prev) => (prev.length < MAX_CASH_DIGITS ? prev + digit : prev))
            }
            onBackspace={() => setDigits((prev) => prev.slice(0, -1))}
            onClear={() => setDigits('')}
          />

          <TouchButton variant="success" size="xl" fullWidth disabled={!canPay} onClick={handlePay}>
            {isSubmitting ? 'Obrada plaćanja…' : 'Naplati gotovinom'}
          </TouchButton>
        </div>
      )}
    </div>
  );
}
