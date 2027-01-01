import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, LicenceLockBanner, TouchButton } from '@/components';
import { BackToTop } from '@/components/BackToTop';
import { DemoChip } from '@/components/DemoChip';
import { gatewayClient } from '@/api/gatewayClient';
import { config } from '@/utils/config';
import { getActiveTenantId } from '@/utils/tenant';
import { formatMinor } from '@/utils/money';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';
import { useLicenceLockStore } from '@/stores/licenceLock';
import {
  issueFiscalInvoice,
  getFiscalComplianceMode,
  getReceiptMode,
  FISCAL_ONLY,
  type FiscalComplianceMode,
  type ReceiptKind,
  type ReceiptMode,
} from '@/services/fiscal';
import {
  isFiscalGenuinelyFailed,
  resolveFiscalUiOutcome,
  resolveFiscalUiOutcomeForError,
  resolveFiscalUiOutcomeForLicenceLock,
} from '@/services/fiscalComplianceUi';
import { licenceLockHeadline, licenceLockOf } from '@/utils/licenceLock';
import { printReceipt } from '@/services/print';
import { readClosedKind, rememberClosedKind } from '@/utils/closedReceiptKind';
import { AddPaymentPanel, type AddPaymentSubmission } from '@/features/payment/AddPaymentPanel';
import { PaymentLedger } from '@/features/payment/PaymentLedger';
import { toFiscalPayments } from '@/features/payment/paymentMath';
import { OpenCashSessionDialog } from '@/features/payment/OpenCashSessionDialog';
import { isCashBlocked, useOpenCashSession } from '@/features/payment/useOpenCashSession';
import { usePaymentSummary, type PaymentSummary } from '@/features/payment/usePaymentSummary';
import { SplitByItemsPanel } from '@/features/splitByItems/SplitByItemsPanel';
import type { Allocation, ItemBalance } from '@/features/splitByItems/itemSplitMath';

const FISCAL_RESULT_AUTO_CONTINUE_MS = 8000; // auto-advance so a busy cashier is never stuck here

interface FiscalResultBanner {
  variant: 'success' | 'warning' | 'error';
  message: string;
  invoiceNumber?: string | null;
  verificationUrl?: string | null;
}

/** What the guest handed over on the payment that closed the bill (0/0 for card). */
interface ClosingTender {
  tenderedMinor: number;
  changeMinor: number;
}

const NON_FISCAL_RESULT: FiscalResultBanner = {
  variant: 'warning',
  message: 'Račun je zatvoren kao NEFISKALNI. Fiskalni račun nije izdat.',
};

/** Raised instead of printing a slip whose receipt kind is unknown (see finalizeClosedBill). */
class UnlabelledSlipError extends Error {}

function errorCodeOf(error: unknown): string | null {
  const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return typeof code === 'string' ? code : null;
}

export function PaymentPage() {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const { orderId, locationId, items, currency, reset } = useCartStore();

  const ledger = usePaymentSummary(orderId);
  const {
    session: cashSession,
    retry: retryCashSession,
    adopt: adoptCashSession,
  } = useOpenCashSession(locationId);
  const [openShiftDialog, setOpenShiftDialog] = useState(false);
  // Under a licence lock the gateway refuses opening a shift (423, owner decision), so the
  // button would only lead to a refusal; the notice below says how the till works instead.
  // Only the gateway's 423 refuses a shift; a cloud 402 does not, so it must not hide the button.
  const licenceLock = useLicenceLockStore((s) => s.gateway);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [lastChangeMinor, setLastChangeMinor] = useState<number | null>(null);
  const [closingTender, setClosingTender] = useState<ClosingTender | null>(null);
  const [fiscalResult, setFiscalResult] = useState<FiscalResultBanner | null>(null);
  const [printStatus, setPrintStatus] = useState<'queued' | 'unavailable' | 'unlabelled' | null>(
    null
  );
  // True only when fiscal_compliance_mode = 'required' at this location AND fiscal issuance
  // has genuinely (terminally) failed. Payment already succeeded and stays captured — Payment
  // and Fiscalization remain separate aggregate states — but the UI must make this an
  // unmistakable compliance problem requiring an explicit manual retry or supervisor action,
  // never an auto-dismissing banner. See docs/superpowers/specs/2026-08-17-fiscalization-
  // design.md and Phase 5 spec §6/16/86/113/147-148 (fiscal_compliance_mode).
  const [fiscalBlocked, setFiscalBlocked] = useState(false);
  const [isRetryingFiscal, setIsRetryingFiscal] = useState(false);
  const [isFinalizing, setIsFinalizing] = useState(false);
  // Fail-closed until the gateway answers. The previous 'optional' seed meant a payment taken
  // before the lookup resolved (or with the lookup still in flight) was judged under the
  // permissive rule by default — the same client-side fail-open getFiscalComplianceMode had.
  const complianceModeRef = useRef<FiscalComplianceMode>('required');
  const autoContinueTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The summary that closed the bill — the fiscal retry must fiscalize exactly these tenders.
  const closedSummaryRef = useRef<PaymentSummary | null>(null);

  // Progress of the 503 LockStateUnknown retries ("Pokušavam ponovo 2/3") and the way to end them.
  // `cancellable` is true only while the till is waiting between tries; once a request is on its
  // way the gateway may issue the document, so it can no longer be cancelled.
  const [fiscalRetry, setFiscalRetry] = useState<{ text: string; cancellable: boolean } | null>(
    null
  );
  const fiscalAbort = useRef<AbortController | null>(null);
  const unmounted = useRef(false);
  const blockedActions = useRef<HTMLDivElement | null>(null);
  // Narrow layout scrolls the whole grid, wide layout scrolls each column on its own.
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const billRef = useRef<HTMLDivElement | null>(null);
  const actionRef = useRef<HTMLDivElement | null>(null);

  // Split by items (behind config.features.splitByItems, off by default): the cashier picks lines,
  // the picked amount is then taken with the usual tender and booked with its allocations.
  const [byItems, setByItems] = useState(false);
  const [balances, setBalances] = useState<ItemBalance[] | null>(null);
  const [balancesError, setBalancesError] = useState<string | null>(null);
  const [pickedClaim, setClaim] = useState<{
    allocations: Allocation[];
    totalMinor: number;
    /** The ledger's paid sum when the lines were picked; any later payment makes the pick stale. */
    atPaidMinor: number | undefined;
  } | null>(null);
  const [balancesNonce, setBalancesNonce] = useState(0);
  const [splitNotice, setSplitNotice] = useState<string | null>(null);
  const paidMinor = ledger.summary?.paidMinor;
  // A pick is only valid against the balances it was made on: once the paid sum moves (this till
  // or another one booked something) the lines are picked again from the re-read balances.
  const claim = pickedClaim && pickedClaim.atPaidMinor === paidMinor ? pickedClaim : null;
  const splitActive = config.features.splitByItems && byItems;

  useEffect(() => {
    unmounted.current = false;
    return () => {
      // Leaving the screen only cancels the auto-continue (reset() and navigate('/tables') would
      // pull the cashier out of wherever they went). The fiscal attempts are NOT aborted: the
      // sale is already paid, and stopping them would leave it without a receipt.
      unmounted.current = true;
      if (autoContinueTimer.current) clearTimeout(autoContinueTimer.current);
    };
  }, []);

  // A blocked result is an alert: put the keyboard on its first action (also after "Otkaži",
  // whose button disappears with the progress block).
  useEffect(() => {
    if (fiscalBlocked && !isRetryingFiscal)
      blockedActions.current?.querySelector('button')?.focus();
  }, [fiscalBlocked, isRetryingFiscal, fiscalResult]);

  // What is left to pay per line. Re-read after every payment (paidMinor moves), so a line another
  // guest just paid never stays selectable. A failure leaves the whole-bill tender available.
  useEffect(() => {
    if (!splitActive || !orderId) return;
    let cancelled = false;
    // Never show the old balances while the new ones are on their way, or after a failed read:
    // a line another guest just paid would still look open and be charged a second time.
    setBalances(null);
    setBalancesError(null);
    gatewayClient
      .get<ItemBalance[]>(`/orders/${orderId}/item-balances`)
      .then((next) => {
        if (cancelled) return;
        setBalances(next);
      })
      .catch(() => {
        if (cancelled) return;
        setBalances(null);
        setBalancesError('Podela po stavkama trenutno nije dostupna. Naplatite ceo račun.');
      });
    return () => {
      cancelled = true;
    };
  }, [splitActive, orderId, paidMinor, balancesNonce]);

  // Warm the location's mode on entry. A terminal or unknown issuance outcome must re-read it
  // because a manager could have changed it while this screen was open.
  useEffect(() => {
    if (!locationId) return;
    let cancelled = false;
    getFiscalComplianceMode(getActiveTenantId(), locationId).then((mode) => {
      if (!cancelled) complianceModeRef.current = mode;
    });
    return () => {
      cancelled = true;
    };
  }, [locationId]);

  // Test mode (training) is the server's call: the till shows what it is told and offers the
  // non-fiscal close only when canChooseNonFiscal says so. No answer = real fiscal receipts only.
  const [receiptMode, setReceiptMode] = useState<ReceiptMode>(FISCAL_ONLY);
  const [nonFiscal, setNonFiscal] = useState(false);
  const closedKindRef = useRef<ReceiptKind | null>(null);
  // Whether the last issuance produced a real receipt; with an unknown kind that is what lets a slip print.
  const issuedRef = useRef(false);
  const reloadReceiptMode = () =>
    getReceiptMode().then((mode) => {
      if (unmounted.current) return;
      setReceiptMode(mode);
      if (!mode.canChooseNonFiscal) setNonFiscal(false);
    });
  useEffect(() => {
    if (orderId && locationId) void reloadReceiptMode();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read when the bill or location changes
  }, [orderId, locationId]);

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

  // Voided lines are not part of the bill the gateway totals (it excludes them too since the
  // item void moved to the gateway), so they are not on the receipt.
  const billItems = items.filter((item) => item.status !== 'voided');
  const billItemsMinor = billItems.reduce((sum, item) => sum + item.lineTotalMinor, 0);

  /**
   * The fiscal receipt is built from these item lines and the gateway's total. If the two
   * disagree -- a removed item the gateway still counted (final review C1), or a cart that is
   * stale after a reload -- both taking the money and signing the receipt would be wrong, so
   * neither is offered. Null when they agree.
   */
  function billMismatch(summary: PaymentSummary | null): string | null {
    if (!summary || billItemsMinor === summary.totalMinor) return null;
    return (
      `Stavke na kasi i račun se ne slažu (stavke ${formatMinor(billItemsMinor, currency)}, ` +
      `račun ${formatMinor(summary.totalMinor, currency)}). ` +
      'Vratite se na narudžbu i proverite stavke pre naplate.'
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
   * Attempts to issue the fiscal invoice for the closed bill and applies the fail-closed
   * compliance signal. Returns true when the UI must block (fiscal_compliance_mode = 'required'
   * and issuance genuinely/terminally failed or the call itself blew up), in which case the
   * caller must NOT start the auto-continue timer.
   *
   * The tenders come from the gateway's own ledger (captured payments only), grouped into one
   * Cash and one Card line, and the total is the gateway's — the fiscal route refuses a tender
   * list that does not add up to it (PAYMENTS_TOTAL_MISMATCH).
   */
  async function attemptFiscalIssuance(
    summary: PaymentSummary,
    locationIdArg: string,
    cashierId: string
  ): Promise<boolean> {
    const tenantId = getActiveTenantId();
    const readModeAfterFailure = () =>
      getFiscalComplianceMode(tenantId, locationIdArg, { requireFresh: true });
    // The trace is written BEFORE anything is sent and removed only by a receipt: a reload (F5) or
    // a sign-out in the middle of fiscalization would otherwise leave a paid sale without one and
    // without any warning. The banner is hidden on this screen, which shows the state itself.
    // Table and time are taken ONCE, here: the second call comes after an await, by which time the
    // cashier may have gone back and picked another table, and the cart then names that one.
    const tableId = useCartStore.getState().tableId;
    const table = useTablesStore.getState().tables.find((t) => t.id === tableId);
    const tableLabel = table ? (table.name ?? `Sto ${table.number}`) : undefined;
    const at = new Date().toISOString();
    const flagUnfiscalized = (message: string) => {
      useUnfiscalizedStore.getState().add({
        orderId: orderId as string,
        message,
        totalMinor: summary.totalMinor,
        currency,
        tableLabel,
        locationId: locationIdArg,
        tenantId,
        at,
      });
    };
    flagUnfiscalized('Fiskalizacija je počela, ali nije potvrđena.');
    const mismatch = billMismatch(summary);
    if (mismatch) {
      // Never sign a receipt whose lines do not add up to its total. Blocking keeps the retry
      // button up, so the sale is not silently left unfiscalized either.
      setFiscalResult({ variant: 'error', message: mismatch });
      setFiscalBlocked(true);
      return true;
    }
    let outcome;
    let cancelledByCashier = false;
    const controller = new AbortController();
    fiscalAbort.current = controller;
    setFiscalRetry(null);
    try {
      const document = await issueFiscalInvoice(
        {
          tenantId,
          locationId: locationIdArg,
          orderId: orderId as string,
          totalAmountMinor: summary.totalMinor,
          items: billItems.map((item) => ({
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
          payments: toFiscalPayments(summary.payments),
          cashier: cashierId,
        },
        {
          signal: controller.signal,
          onRetry: (retry, max) =>
            setFiscalRetry({ text: `Pokušavam ponovo ${retry}/${max}`, cancellable: true }),
          onResend: () => setFiscalRetry((r) => (r ? { ...r, cancellable: false } : r)),
        }
      );
      // The document says what it is: a bill closed in training mode whose closing answer was lost
      // (or closed on another terminal) is only recognised here, and its slip must say so.
      if (document.receipt_kind === 'training') {
        rememberClosedKind(orderId as string, 'training');
        closedKindRef.current = 'training';
      }
      const mode = isFiscalGenuinelyFailed(document)
        ? await readModeAfterFailure()
        : complianceModeRef.current;
      outcome = resolveFiscalUiOutcome(mode, document);
      issuedRef.current = outcome.kind === 'success';
    } catch (error) {
      // The gateway closed this bill as non-fiscal (an earlier visit, or another terminal): there is
      // no fiscal document to issue and nothing missing. Remember it, drop the "unfiscalized"
      // trace written above, and let the slip go out labelled.
      if (errorCodeOf(error) === 'ORDER_CLOSED_NON_FISCAL') {
        rememberClosedKind(orderId as string, 'non_fiscal');
        closedKindRef.current = 'non_fiscal';
        useUnfiscalizedStore.getState().dismiss(orderId as string);
        setFiscalBlocked(false);
        setFiscalRetry(null);
        if (!unmounted.current) setFiscalResult(NON_FISCAL_RESULT);
        return false;
      }
      // Also a cancelled wait: the last answer was "gateway could not read its lock state", which
      // writes nothing, so this reads as a failed call.
      cancelledByCashier = controller.signal.aborted;
      // A 423 from the licence lock is a verdict, not a failed call: nothing was issued, and the
      // cashier is told whether the licence expired or the subscription was cancelled.
      const lock = licenceLockOf(error);
      const mode = await readModeAfterFailure();
      outcome = lock
        ? resolveFiscalUiOutcomeForLicenceLock(mode, 'sale', lock)
        : resolveFiscalUiOutcomeForError(mode);
    } finally {
      if (fiscalAbort.current === controller) fiscalAbort.current = null;
      setFiscalRetry(null);
    }

    // A wait the cashier cancelled is not an answer: the receipt is still missing, so the screen
    // keeps its retry (also in 'optional' mode, where it would otherwise move on by itself).
    const hold = outcome.blocked || cancelledByCashier;
    // A receipt that finally exists ends any earlier warning for this sale (also one raised by a
    // previous visit to this screen): a stale banner would invite a second, manual receipt.
    if (outcome.kind === 'success') useUnfiscalizedStore.getState().dismiss(orderId as string);
    else flagUnfiscalized(outcome.message);
    // The screen is gone (browser back): its retry button is gone too; the banner carries it.
    if (unmounted.current) return hold;
    setFiscalResult({
      variant:
        outcome.kind === 'success' ? 'success' : outcome.kind === 'blocked' ? 'error' : 'warning',
      message: outcome.message,
      invoiceNumber: outcome.kind === 'success' ? outcome.invoiceNumber : undefined,
      verificationUrl: outcome.kind === 'success' ? outcome.verificationUrl : undefined,
    });
    setFiscalBlocked(hold);
    return hold;
  }

  async function handleRetryFiscal() {
    const summary = closedSummaryRef.current;
    if (!user || !locationId || !summary || isRetryingFiscal) return;
    setIsRetryingFiscal(true);
    try {
      const blocked = await attemptFiscalIssuance(summary, locationId, user.id);
      // A slip that was held back because its kind was unknown can go out now that it is known.
      if (printStatus === 'unlabelled' && closingTender)
        await printClosedSlip(summary, closingTender);
      if (!blocked && !unmounted.current) {
        autoContinueTimer.current = setTimeout(handleContinue, FISCAL_RESULT_AUTO_CONTINUE_MS);
      }
    } finally {
      setIsRetryingFiscal(false);
    }
  }

  /** Sends the slip of the closed bill to the printer (or says why not); see finalizeClosedBill. */
  async function printClosedSlip(summary: PaymentSummary, tender: ClosingTender) {
    if (!user || !locationId) return;
    // Printing is a third independent best-effort side effect, in its own try/catch —
    // it must never block or roll back the payment (already captured above) or interact
    // with fiscal issuance (handled above, also independently). The site-gateway print
    // queue owns retry/backoff asynchronously, so there's nothing to await beyond the
    // initial enqueue — a lightweight status line is enough, no blocking UI.
    // At a location that can close a bill as training or non-fiscal, a slip whose kind nobody knows
    // (the closing answer was lost, the bill was closed elsewhere, and no real receipt came back
    // either) could be an unmarked copy of a test bill. It is not printed; the cashier is told.
    const kindUnknown =
      closedKindRef.current === null &&
      !issuedRef.current &&
      (receiptMode.trainingMode || receiptMode.trainingSuspended || receiptMode.canChooseNonFiscal);
    try {
      if (kindUnknown) throw new UnlabelledSlipError();
      await printReceipt({
        tenantId: getActiveTenantId(),
        locationId,
        orderId: orderId as string,
        items: billItems.map((item) => ({
          name: item.productName,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
          lineTotalMinor: item.lineTotalMinor,
        })),
        totalMinor: summary.totalMinor,
        currency,
        tenderedMinor: tender.tenderedMinor,
        changeMinor: tender.changeMinor,
        cashier: user.id,
        requestedBy: user.id,
        // Read back from the ref: the issuance call above may have learned the kind from a 409.
        receiptKind:
          closedKindRef.current === 'training' || closedKindRef.current === 'non_fiscal'
            ? closedKindRef.current
            : undefined,
      });
      setPrintStatus('queued');
    } catch (error) {
      setPrintStatus(error instanceof UnlabelledSlipError ? 'unlabelled' : 'unavailable');
    }
  }

  /**
   * The bill is fully paid: fiscalize, print, then auto-continue — exactly the post-payment
   * chain the single-cash screen ran, now fed by the whole ledger. Each step stays
   * best-effort and independent: none of them can roll back a payment that is already captured.
   */
  async function finalizeClosedBill(
    summary: PaymentSummary,
    tender: ClosingTender,
    passedKind: ReceiptKind | null = null
  ) {
    if (!user || !locationId) return;
    // After a reload the closing payment's answer is gone: fall back to the kind kept for this
    // order, so a non-fiscal bill is not sent to fiscalization and its slip stays labelled.
    const kind = passedKind ?? readClosedKind(orderId as string);
    rememberClosedKind(orderId as string, kind);
    closedSummaryRef.current = summary;
    closedKindRef.current = kind;
    issuedRef.current = false;
    setClosingTender(tender);
    setIsFinalizing(true);
    setPrintStatus(null);
    setFiscalBlocked(false);

    // A bill the gateway closed as non-fiscal has no fiscal document to issue (the route would
    // refuse it with ORDER_CLOSED_NON_FISCAL) and no missing receipt to warn about: the result
    // says plainly what it is, and the slip below says it too.
    let blocked = false;
    if (kind === 'non_fiscal') {
      setFiscalResult(NON_FISCAL_RESULT);
    } else {
      blocked = await attemptFiscalIssuance(summary, locationId, user.id);
    }

    await printClosedSlip(summary, tender);
    setIsFinalizing(false);

    // A REQUIRED-mode terminal fiscal failure must not silently auto-continue — the cashier
    // has to take an explicit action (manual retry or supervisor override) instead. And a screen
    // that was left meanwhile must not navigate anyone away 8 s later.
    if (!blocked && !unmounted.current) {
      autoContinueTimer.current = setTimeout(handleContinue, FISCAL_RESULT_AUTO_CONTINUE_MS);
    }
  }

  async function handleSubmit(submission: AddPaymentSubmission): Promise<boolean> {
    if (!user || isSubmitting) return false;
    if (billMismatch(ledger.summary)) return false;
    // Cash waits for the shift lookup (final review I4); the panel disables it too.
    if (submission.methodType === 'cash' && cashSession.status === 'loading') return false;
    // The allocations must add up to the booked amount. A cash tender below the picked total
    // would book less than the lines claim, so it is refused here instead of by a 409.
    const allocations = splitActive && claim ? claim.allocations : undefined;
    if (allocations && submission.amountMinor !== claim?.totalMinor) {
      setSplitNotice('Primljeno mora pokriti ceo iznos odabranih stavki.');
      return false;
    }
    setSplitNotice(null);
    // Disable immediately (isSubmitting flips synchronously before the network call resolves)
    // so a double-tap can never fire two capture requests — the payment id covers the
    // network-retry case, this covers the UI-level double-click case.
    setIsSubmitting(true);
    setLastChangeMinor(null);

    // 'non_fiscal' is only valid on the payment that closes the bill; the gateway refuses it earlier.
    const closing = !!ledger.summary && submission.amountMinor >= ledger.summary.remainingMinor;
    const askedNonFiscal = nonFiscal && receiptMode.canChooseNonFiscal && closing;
    const receiptKind = askedNonFiscal ? ({ receiptKind: 'non_fiscal' } as const) : {};

    let summary: PaymentSummary;
    try {
      // Payments go through the Site Gateway (local_payments + outbox, one transaction), so
      // they are recorded even while the WAN is down. Card is included: the terminal is
      // standalone and authorises with its own acquirer regardless of this gateway's link.
      summary = await ledger.record(
        submission.methodType === 'cash'
          ? {
              methodType: 'cash',
              amountMinor: submission.amountMinor,
              cashSessionId: cashSession.status === 'open' ? cashSession.id : undefined,
              allocations,
              ...receiptKind,
            }
          : {
              methodType: 'card',
              amountMinor: submission.amountMinor,
              reference: submission.reference,
              allocations,
              ...receiptKind,
            }
      );
    } catch (err) {
      setIsSubmitting(false);
      // Refused before anything was written (test mode switched off, or it never applied): drop
      // the non-fiscal choice and re-read the mode, so the next tap is a plain fiscal payment.
      const code = (err as { code?: string | null } | null)?.code;
      if (code === 'NON_FISCAL_NOT_ALLOWED' || code === 'TRAINING_CLOSED') {
        setNonFiscal(false);
        void reloadReceiptMode();
      }
      // A refused or lost payment says nothing about which lines are still open: drop the pick
      // and re-read the balances, so the cashier picks again from what the gateway really holds.
      if (allocations) {
        setClaim(null);
        setBalancesNonce((n) => n + 1);
      }
      return false; // the hook already put the Serbian reason in the error banner
    }
    setIsSubmitting(false);
    // Booked: the next guest picks their own lines from the re-read balances.
    if (allocations) setClaim(null);

    const tender: ClosingTender =
      submission.methodType === 'cash'
        ? { tenderedMinor: submission.tenderedMinor, changeMinor: submission.changeMinor }
        : { tenderedMinor: 0, changeMinor: 0 };
    if (submission.methodType === 'cash' && submission.changeMinor > 0) {
      setLastChangeMinor(submission.changeMinor);
    }

    // Print by what the gateway APPLIED, never by what was asked. If it stayed silent about a
    // non-fiscal request, the bill cannot have been fiscalized, so it is treated as non-fiscal.
    const applied = ledger.lastReceiptKind.current ?? (askedNonFiscal ? 'non_fiscal' : null);
    if (summary.closed) await finalizeClosedBill(summary, tender, applied);
    return true;
  }

  async function handleVoid(paymentId: string) {
    setLastChangeMinor(null);
    return ledger.voidPayment(paymentId);
  }

  const summary = ledger.summary;
  const cashBlocked = isCashBlocked(cashSession);
  const showResult = fiscalResult !== null || isFinalizing;
  const mismatch = billMismatch(summary);
  const showSplitToggle =
    config.features.splitByItems && !!summary && !summary.closed && !showResult && !mismatch;
  // Owner/admin sessions carry every permission key (RbacService.getEffectivePermissions).
  const canVoid = user?.permissions?.includes('payments.void') === true;

  return (
    <div className="payment-page">
      <header className="pos-header">
        <div className="pos-header-brand">
          <Logo wordmark={false} />
          <h1 className="gradient-heading">Naplata</h1>
          <DemoChip />
          {receiptMode.trainingMode && (
            <span className="demo-chip" role="status">
              TEST REŽIM
            </span>
          )}
        </div>
        <TouchButton
          variant="secondary"
          size="sm"
          onClick={() => navigate('/orders')}
          disabled={isSubmitting || showResult}
        >
          Nazad
        </TouchButton>
      </header>

      {/* Lets the cashier re-check after the owner renewed; without it a gateway lock would stay
          on this screen until the next reload. */}
      <LicenceLockBanner />

      {receiptMode.trainingSuspended && (
        <div className="banner banner--error" role="alert" data-testid="training-suspended">
          Test režim je uključen, ali je pauziran: pravi fiskalni račun čeka slanje ili nije izdat.
          {/* Where the cashier may still pick non-fiscal (an optional-fiscal location), "real" is not
              what happens to every bill: the choice below decides, so the note must not claim it. */}
          {!receiptMode.canChooseNonFiscal &&
            ' Novi računi se izdaju kao PRAVI fiskalni i idu na PFR.'}
        </div>
      )}

      {ledger.error && (
        <div className="banner banner--error" role="alert">
          {ledger.error}
        </div>
      )}

      <div className="payment-layout" ref={layoutRef}>
        <div className="payment-layout__bill" ref={billRef}>
          {summary ? (
            <PaymentLedger
              summary={summary}
              currency={currency}
              busy={isSubmitting || showResult}
              canVoid={canVoid}
              onVoid={handleVoid}
            />
          ) : (
            <div className="payment-summary payment-summary--loading" aria-busy={ledger.loading}>
              {ledger.loading ? (
                'Učitavanje uplata…'
              ) : (
                <TouchButton variant="secondary" size="lg" onClick={() => void ledger.refresh()}>
                  Pokušaj ponovo
                </TouchButton>
              )}
            </div>
          )}

          {receiptMode.canChooseNonFiscal &&
            summary &&
            !summary.closed &&
            !showResult &&
            !mismatch && (
              <div className="banner banner--warning" role="group" aria-label="Vrsta računa">
                <span>
                  {receiptMode.trainingMode ? 'Test režim: ' : ''}
                  račun koji se zatvara ovom uplatom može biti nefiskalni.
                </span>
                <TouchButton
                  variant={nonFiscal ? 'primary' : 'secondary'}
                  size="sm"
                  aria-pressed={nonFiscal}
                  disabled={isSubmitting}
                  onClick={() => setNonFiscal((v) => !v)}
                >
                  {nonFiscal ? 'Nefiskalno: uključeno' : 'Zatvori nefiskalno'}
                </TouchButton>
              </div>
            )}

          {lastChangeMinor !== null && !showResult && (
            <div className="change-callout" aria-live="polite">
              <span>Vratite kusur</span>
              <strong>{formatMinor(lastChangeMinor, currency)}</strong>
            </div>
          )}

          {/* Guest-request / order-ready toasts land here instead of over the tender
              switch and fiscal banner (OrderReadyToast portals into `.toast-lane`). Below
              the bill, so a toast arriving mid-payment never shifts a control under a finger
              on the wide layout. */}
          <div className="toast-lane" />
        </div>

        <div className="payment-layout__action" ref={actionRef}>
          {showSplitToggle && (
            <div className="segmented" role="group" aria-label="Način naplate">
              <button
                type="button"
                className="segmented__option"
                aria-pressed={!byItems}
                disabled={isSubmitting}
                onClick={() => {
                  setByItems(false);
                  setClaim(null);
                  setSplitNotice(null);
                }}
              >
                Ceo račun
              </button>
              <button
                type="button"
                className="segmented__option"
                aria-pressed={byItems}
                disabled={isSubmitting}
                onClick={() => setByItems(true)}
              >
                Po stavkama
              </button>
            </div>
          )}
          {showSplitToggle && splitActive && claim && (
            <TouchButton
              variant="secondary"
              size="md"
              disabled={isSubmitting}
              onClick={() => setClaim(null)}
            >
              Izmeni stavke
            </TouchButton>
          )}
          {splitNotice && (
            <div className="banner banner--error" role="alert">
              {splitNotice}
            </div>
          )}
          {showResult ? (
            <div className="fiscal-result">
              {closingTender && closingTender.tenderedMinor > 0 && (
                <div className="payment-card">
                  <div className="payment-row payment-row--tendered">
                    <span>Primljeno (gotovina)</span>
                    <span>{formatMinor(closingTender.tenderedMinor, currency)}</span>
                  </div>
                  <div className="payment-row payment-row--change">
                    <span>Kusur</span>
                    <span>{formatMinor(closingTender.changeMinor, currency)}</span>
                  </div>
                </div>
              )}
              {fiscalRetry && (
                <div
                  className="fiscal-result__detail"
                  aria-live="polite"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && fiscalRetry.cancellable) fiscalAbort.current?.abort();
                  }}
                >
                  Izdavanje fiskalnog računa… {fiscalRetry.text}
                  {fiscalRetry.cancellable && (
                    <TouchButton
                      variant="secondary"
                      size="md"
                      onClick={() => fiscalAbort.current?.abort()}
                    >
                      Otkaži
                    </TouchButton>
                  )}
                </div>
              )}
              {fiscalResult && !isRetryingFiscal ? (
                <>
                  <div
                    className={`banner banner--${fiscalResult.variant === 'success' ? 'success' : fiscalResult.variant === 'error' ? 'error' : 'warning'}`}
                    role="status"
                  >
                    <span>
                      {fiscalResult.message}
                      {fiscalResult.invoiceNumber
                        ? ` Broj računa: ${fiscalResult.invoiceNumber}.`
                        : ''}
                    </span>
                  </div>
                  {fiscalResult.verificationUrl && (
                    <div className="fiscal-result__detail">{fiscalResult.verificationUrl}</div>
                  )}
                </>
              ) : (
                !fiscalRetry && (
                  <div className="fiscal-result__detail" aria-live="polite">
                    Izdavanje fiskalnog računa…
                  </div>
                )
              )}
              {printStatus === 'queued' && (
                <div className="fiscal-result__detail">🖶 Račun poslat na štampu</div>
              )}
              {printStatus === 'unlabelled' && (
                <div className="fiscal-result__detail">
                  🖶 Listić nije štampan: nije poznato da li je račun fiskalni. Proverite stanje
                  računa.
                </div>
              )}
              {printStatus === 'unavailable' && (
                <div className="fiscal-result__detail">
                  🖶 Štampanje računa trenutno nije dostupno
                </div>
              )}
              {fiscalResult &&
                (fiscalBlocked ? (
                  // fiscal_compliance_mode = 'required' + terminal fiscal failure: no
                  // auto-continue, no soft-dismiss banner — an explicit action is mandatory
                  // (manual retry, or a supervisor override of the already-captured-but-
                  // unfiscalized sale).
                  <div className="fiscal-result__blocked" role="alert" ref={blockedActions}>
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
                    {/* Not while a manual try is running: a request on its way may still issue
                        the receipt, and continuing now invites a second one by hand. */}
                    <TouchButton
                      variant="secondary"
                      size="lg"
                      fullWidth
                      onClick={handleContinue}
                      disabled={isRetryingFiscal}
                    >
                      Nastavi bez fiskalizacije (supervizor)
                    </TouchButton>
                  </div>
                ) : (
                  <TouchButton variant="primary" size="xl" fullWidth onClick={handleContinue}>
                    Nastavi
                  </TouchButton>
                ))}
            </div>
          ) : mismatch ? (
            <div className="bill-mismatch">
              <div className="banner banner--error" role="alert">
                {mismatch}
              </div>
              <TouchButton
                variant="secondary"
                size="lg"
                fullWidth
                onClick={() => navigate('/orders')}
              >
                Nazad na narudžbu
              </TouchButton>
            </div>
          ) : summary?.closed ? (
            // The bill was already fully paid when this screen opened (e.g. the terminal was
            // reloaded between the last payment and the receipt). Fiscal issuance is idempotent
            // per order on the gateway, so finishing here cannot produce a second receipt.
            <div className="fiscal-result">
              <div className="banner banner--success">Račun je u potpunosti plaćen.</div>
              <TouchButton
                variant="primary"
                size="xl"
                fullWidth
                onClick={() =>
                  void finalizeClosedBill(summary, { tenderedMinor: 0, changeMinor: 0 })
                }
              >
                Izdaj fiskalni račun
              </TouchButton>
            </div>
          ) : summary && splitActive && !claim ? (
            balances ? (
              <SplitByItemsPanel
                lines={billItems.map((item) => ({
                  orderItemId: item.id,
                  name: item.productName,
                  quantity: item.quantity,
                }))}
                balances={balances}
                currency={currency}
                submitting={isSubmitting}
                confirmLabel="Dalje"
                onConfirm={(allocations, totalMinor) => {
                  setSplitNotice(null);
                  setClaim({ allocations, totalMinor, atPaidMinor: paidMinor });
                }}
              />
            ) : balancesError ? (
              <div className="banner banner--error" role="alert">
                {balancesError}
              </div>
            ) : (
              <div className="payment-summary payment-summary--loading" role="status">
                Učitavanje stavki…
              </div>
            )
          ) : summary ? (
            <AddPaymentPanel
              fixedDueMinor={splitActive ? claim?.totalMinor : undefined}
              remainingMinor={summary.remainingMinor}
              paymentsCount={summary.payments.length}
              currency={currency}
              submitting={isSubmitting}
              cashBlocked={cashBlocked}
              cashLoading={cashSession.status === 'loading'}
              cashNotice={
                <div className="cash-blocked">
                  <span>
                    {cashSession.status === 'unknown'
                      ? cashSession.reason
                      : licenceLock
                        ? `${licenceLockHeadline(licenceLock)} Gotovina radi samo ako je smena već otvorena, kartica radi.`
                        : 'Nema otvorene smene — otvorite kasu'}
                  </span>
                  <div className="cash-blocked__actions">
                    <TouchButton variant="secondary" size="md" onClick={retryCashSession}>
                      Proveri ponovo
                    </TouchButton>
                    {/* Only when the cloud said no shift is open. After a FAILED lookup a
                        shift may well be open already, and opening one there is how a second
                        shift appeared next to the real one. */}
                    {cashSession.status === 'none' && !licenceLock && (
                      <TouchButton
                        variant="primary"
                        size="md"
                        onClick={() => setOpenShiftDialog(true)}
                      >
                        Otvori smenu
                      </TouchButton>
                    )}
                  </div>
                </div>
              }
              onSubmit={handleSubmit}
            />
          ) : null}
        </div>
      </div>

      {/* "Nazad na vrh" for a long bill; each button hides itself until its own panel scrolled. */}
      <BackToTop scrollRef={layoutRef} />
      <BackToTop scrollRef={billRef} />
      <BackToTop scrollRef={actionRef} />

      {openShiftDialog && (
        <OpenCashSessionDialog
          tenantId={user?.tenantId || getActiveTenantId()}
          locationId={locationId}
          employeeId={user?.id}
          currency={currency}
          onOpened={(sessionId) => {
            adoptCashSession(sessionId);
            setOpenShiftDialog(false);
          }}
          onRecheck={() => {
            setOpenShiftDialog(false);
            retryCashSession();
          }}
          onCancel={() => setOpenShiftDialog(false)}
        />
      )}
    </div>
  );
}
