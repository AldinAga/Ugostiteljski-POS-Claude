import { useCallback, useEffect, useRef, useState } from 'react';
import { gatewayClient } from '@/api/gatewayClient';
import { useAuthStore, useCartStore } from '@/stores';
import { extractErrorMessage } from '@/utils/errors';
import { newIdempotencyKey } from '@/utils/idempotency';
import { licenceLockHeadline, licenceLockOf } from '@/utils/licenceLock';
import { formatMinor } from '@/utils/money';
import type { ReceiptKind } from '@/services/fiscal';

/**
 * One captured payment as the Site Gateway returns it.
 * Contract: apps/site-gateway/src/components/orders/order-routes.ts::toPaymentResponse.
 */
export interface PaymentRecord {
  id: string;
  orderId: string;
  methodType: 'cash' | 'card';
  status: 'captured' | 'voided';
  amountMinor: number;
  tipMinor: number;
  currency: string;
  reference: string | null;
  employeeId: string | null;
  cashSessionId: string | null;
  createdAt: string;
  synced: boolean;
  /** Taken in the cloud (QR guest) before the till adopted the bill; voidable only there. */
  adopted?: boolean;
}

/**
 * Contract: order-routes.ts::toSummaryResponse. `payments` holds CAPTURED payments only — the
 * gateway filters voided rows out of the summary, so everything derived from it (paid sum,
 * fiscal tenders) is already void-free.
 */
export interface PaymentSummary {
  totalMinor: number;
  paidMinor: number;
  remainingMinor: number;
  closed: boolean;
  payments: PaymentRecord[];
}

export interface RecordPaymentInput {
  methodType: 'cash' | 'card';
  amountMinor: number;
  reference?: string;
  /** Ruling R1: cash carries the location's open shift so the cloud books a cash movement. */
  cashSessionId?: string;
  /** Only ever 'non_fiscal', and only on the payment that closes the bill (the gateway refuses it earlier). */
  receiptKind?: 'non_fiscal';
  /** Split by items: which lines this payment covers; they add up to amountMinor. */
  allocations?: ReadonlyArray<{ orderItemId: string; amountMinor: number }>;
}

/** A gateway refusal, already translated into the Serbian sentence the cashier sees. */
export class PaymentRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null
  ) {
    super(message);
    this.name = 'PaymentRequestError';
  }
}

interface GatewayErrorBody {
  error?: unknown;
  code?: unknown;
  remainingMinor?: unknown;
}

function responseOf(err: unknown): { status: number; data: GatewayErrorBody } | null {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (!response || typeof response.status !== 'number') return null;
  const data =
    response.data && typeof response.data === 'object' ? (response.data as GatewayErrorBody) : {};
  return { status: response.status, data };
}

/**
 * The gateway answers business refusals as `{ error, code, remainingMinor? }` (order-routes.ts
 * sendGuardError). `extractErrorMessage` only knows cloud-api's `{ message }` shape and would
 * turn every one of these into "Greška servera (409)", so the codes are read here.
 */
export function paymentErrorMessage(
  err: unknown,
  action: 'record' | 'void',
  currency: string
): PaymentRequestError {
  // A locked licence is told apart by code, before the body's `error` is read: the gateway's 423
  // body is the technical label "Locked", which must never reach the cashier. Paying an open bill
  // stays allowed under a lock, so this mostly meets a refused void; the sentence says which.
  const lock = licenceLockOf(err);
  if (lock) {
    return new PaymentRequestError(
      `${licenceLockHeadline(lock)} ${
        action === 'void'
          ? 'Storniranje uplate trenutno nije dostupno.'
          : 'Uplata nije evidentirana.'
      }`,
      null
    );
  }
  const res = responseOf(err);
  const code = typeof res?.data.code === 'string' ? res.data.code : null;

  switch (code) {
    case 'OVERPAYMENT': {
      const remaining = typeof res?.data.remainingMinor === 'number' ? res.data.remainingMinor : 0;
      return new PaymentRequestError(
        `Iznos je veći od preostalog duga (preostalo: ${formatMinor(remaining, currency)})`,
        code
      );
    }
    case 'ORDER_CLOSED':
      return new PaymentRequestError(
        action === 'void'
          ? 'Račun je već zatvoren — uplata se više ne može stornirati.'
          : 'Račun je već plaćen — nova uplata nije moguća.',
        code
      );
    case 'PAYMENT_ID_CONFLICT':
      return new PaymentRequestError(
        'Ova uplata je već evidentirana sa drugim podacima. Proverite spisak uplata pa pokušajte ponovo.',
        code
      );
    case 'NON_FISCAL_NOT_ALLOWED':
    case 'TRAINING_CLOSED':
      // Refused before anything was written: the owner may have switched test mode off meanwhile.
      return new PaymentRequestError(
        'Nefiskalno zatvaranje više nije dozvoljeno. Uplata nije evidentirana: naplatite fiskalno.',
        code
      );
    case 'RECEIPT_KIND_NOT_ON_CLOSING_PAYMENT':
      return new PaymentRequestError(
        'Nefiskalno se bira samo na uplati koja zatvara račun. Uplata nije evidentirana.',
        code
      );
    case 'PAYMENT_NOT_FOUND':
      return new PaymentRequestError('Uplata nije pronađena. Osvežite spisak uplata.', code);
  }

  if (action === 'void' && (!res || res.status >= 500)) {
    // A void has no idempotency key to retry safely, and the answer may be all that was lost
    // (504 from a proxy, a dropped connection): "nije uspelo" would be a claim we cannot make.
    return new PaymentRequestError(
      'Veza je prekinuta ili je server zakasnio: nije sigurno da je uplata stornirana. Proverite spisak uplata pre nego što pokušate ponovo.',
      null
    );
  }
  if (!res || res.status >= 500) {
    // Transport failures keep the existing, tested wording ("Nema veze sa serverom…").
    return new PaymentRequestError(
      res
        ? action === 'void'
          ? 'Storniranje nije uspelo. Pokušajte ponovo.'
          : 'Naplata nije uspela. Pokušajte ponovo.'
        : extractErrorMessage(err, 'Naplata nije uspela. Pokušajte ponovo.'),
      null
    );
  }
  const text = typeof res.data.error === 'string' ? res.data.error : null;
  return new PaymentRequestError(text ?? extractErrorMessage(err), null);
}

/** Fingerprint of one payment attempt: the same tap retried must reuse its idempotency key. */
function attemptFingerprint(orderId: string, input: RecordPaymentInput): string {
  return JSON.stringify([
    orderId,
    input.methodType,
    input.amountMinor,
    input.reference ?? null,
    input.cashSessionId ?? null,
    input.receiptKind ?? null,
    input.allocations ?? null,
  ]);
}

export interface UsePaymentSummary {
  summary: PaymentSummary | null;
  /** True until the first summary load settles (either way). */
  loading: boolean;
  refresh(): Promise<void>;
  record(input: RecordPaymentInput): Promise<PaymentSummary>;
  /** The receipt kind the gateway APPLIED to the last recorded payment (null when it did not say). */
  lastReceiptKind: { current: ReceiptKind | null };
  voidPayment(id: string): Promise<PaymentSummary>;
  error: string | null;
  clearError(): void;
}

/**
 * The order's payment ledger on the Site Gateway: load, record one payment, void one payment.
 *
 * Idempotency: every NEW attempt gets a fresh `id` (the durable payment identity the gateway
 * and cloud-api both key on). When an attempt fails without the gateway having decided anything
 * — no response at all, or a 5xx — the payment may or may not have been written, so tapping
 * again with the same amount and method REUSES that id: the gateway then returns the existing
 * payment instead of capturing a second one. A 4xx is a decision, so the next tap is a new attempt.
 */
export function usePaymentSummary(orderId: string | null): UsePaymentSummary {
  const employeeId = useAuthStore((s) => s.user?.id);
  const currency = useCartStore((s) => s.currency);
  const [summary, setSummary] = useState<PaymentSummary | null>(null);
  const [loading, setLoading] = useState(true);
  // Two separate slots: the refresh that follows a 409 must not wipe the 409's own message.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setError] = useState<string | null>(null);
  const lastReceiptKind = useRef<ReceiptKind | null>(null);
  const pendingAttempt = useRef<{ fingerprint: string; key: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!orderId) return;
    try {
      const next = await gatewayClient.get<PaymentSummary>(`/orders/${orderId}/payments`);
      setSummary(next);
      setLoadError(null);
    } catch (err) {
      const lock = licenceLockOf(err);
      setLoadError(
        lock
          ? `${licenceLockHeadline(lock)} Uplate za ovaj račun trenutno nije moguće učitati.`
          : responseOf(err)
            ? 'Uplate za ovaj račun trenutno nije moguće učitati.'
            : extractErrorMessage(err, 'Uplate za ovaj račun trenutno nije moguće učitati.')
      );
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  useEffect(() => {
    setLoading(true);
    void refresh();
  }, [refresh]);

  const record = useCallback(
    async (input: RecordPaymentInput): Promise<PaymentSummary> => {
      if (!orderId) throw new PaymentRequestError('Nema aktivne narudžbe za naplatu.', null);
      const fingerprint = attemptFingerprint(orderId, input);
      const key =
        pendingAttempt.current?.fingerprint === fingerprint
          ? pendingAttempt.current.key
          : newIdempotencyKey();
      pendingAttempt.current = { fingerprint, key };
      setError(null);

      try {
        lastReceiptKind.current = null;
        const response = await gatewayClient.post<
          PaymentRecord & { summary: PaymentSummary; receiptKind?: ReceiptKind }
        >(`/orders/${orderId}/payments`, {
          id: key,
          methodType: input.methodType,
          amountMinor: input.amountMinor,
          currency,
          employeeId,
          ...(input.reference ? { reference: input.reference } : {}),
          ...(input.cashSessionId ? { cashSessionId: input.cashSessionId } : {}),
          ...(input.receiptKind ? { receiptKind: input.receiptKind } : {}),
          ...(input.allocations?.length ? { allocations: input.allocations } : {}),
        });
        pendingAttempt.current = null;
        lastReceiptKind.current = response.receiptKind ?? null;
        setSummary(response.summary);
        return response.summary;
      } catch (err) {
        const res = responseOf(err);
        if (res && res.status < 500) pendingAttempt.current = null;
        const failure = paymentErrorMessage(err, 'record', currency);
        setError(failure.message);
        // Re-read the ledger after ANY failure. A refusal means it moved under us (someone else
        // paid, or the bill closed). A lost answer (no response, 5xx) may still have been
        // recorded: showing the gateway's real remainder is what stops the cashier from taking
        // the same money again under a different amount, and so a new idempotency key.
        void refresh();
        throw failure;
      }
    },
    [orderId, currency, employeeId, refresh]
  );

  const voidPayment = useCallback(
    async (paymentId: string): Promise<PaymentSummary> => {
      if (!orderId) throw new PaymentRequestError('Nema aktivne narudžbe za naplatu.', null);
      setError(null);
      try {
        const response = await gatewayClient.post<{
          payment: PaymentRecord;
          summary: PaymentSummary;
        }>(`/orders/${orderId}/payments/${paymentId}/void`, { employeeId });
        setSummary(response.summary);
        return response.summary;
      } catch (err) {
        const failure = paymentErrorMessage(err, 'void', currency);
        setError(failure.message);
        // Any failure: a refusal means the ledger moved, a lost answer means the void may be in it.
        void refresh();
        throw failure;
      }
    },
    [orderId, currency, employeeId, refresh]
  );

  const clearError = useCallback(() => {
    setError(null);
    setLoadError(null);
  }, []);

  return {
    summary,
    loading,
    refresh,
    record,
    lastReceiptKind,
    voidPayment,
    error: actionError ?? loadError,
    clearError,
  };
}
