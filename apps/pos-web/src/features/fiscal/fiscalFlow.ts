import { useRef, useState } from 'react';
import type { FiscalComplianceMode, FiscalDocumentListItem } from '@/services/fiscal';
import {
  resolveFiscalUiOutcomeForError,
  resolveFiscalUiOutcomeForLicenceLock,
  type FiscalAction,
  type FiscalUiOutcome,
} from '@/services/fiscalComplianceUi';
import { extractErrorMessage } from '@/utils/errors';
import { licenceLockOf } from '@/utils/licenceLock';

/** Switching the test mode: the owner only (cloud-api catalog; the gateway asks for it in the signed assertion). */
export const TRAINING_PERMISSION = 'fiscal.training.manage';

/** Permission keys the till flows are gated on (cloud-api seeds them; we consume by name). */
export const FISCAL_PERMISSIONS = {
  refund: 'pos.payments.refund',
  copy: 'pos.fiscal.copy',
  advance: 'pos.fiscal.advance',
} as const;

/**
 * Hides what the gateway/cloud would refuse. The gateway still decides; a missing permission
 * list (the /auth/me lookup failed) allows nothing.
 */
export function hasPermission(
  permissions: readonly string[] | undefined,
  key: (typeof FISCAL_PERMISSIONS)[keyof typeof FISCAL_PERMISSIONS] | typeof TRAINING_PERMISSION
): boolean {
  return !!permissions?.includes(key);
}

export type Eligibility = { ok: true } | { ok: false; reason: string | null };

/**
 * Whether a document may be stornoed. `reason: null` means "not a document this action applies
 * to at all" (no button, no explanation); a string is shown in place of the button.
 * Full refund only (owner decision 2026-12-08): a refunded document is simply done.
 */
export function refundEligibility(doc: FiscalDocumentListItem): Eligibility {
  const refundable =
    doc.transaction_type === 'Sale' &&
    (doc.invoice_type === 'Normal' || doc.invoice_type === 'Advance');
  if (!refundable) return { ok: false, reason: null };
  if (doc.status !== 'succeeded') {
    return { ok: false, reason: 'Račun još nije fiskalizovan — storno nije moguć.' };
  }
  if (doc.refundedBy) return { ok: false, reason: 'Račun je već storniran.' };
  return { ok: true };
}

/** Copy is limited to Normal Sale/Refund until the tax-admin answer on Copy-of-Advance (Q4). */
export function copyEligibility(doc: FiscalDocumentListItem): Eligibility {
  if (doc.invoice_type !== 'Normal') return { ok: false, reason: null };
  if (doc.status !== 'succeeded') return { ok: false, reason: 'Original još nije fiskalizovan.' };
  return { ok: true };
}

/**
 * Guards a click handler against a second tap while the first is in flight. The ref, not the
 * state, is the guard: two taps inside one render would both see `busy === false`.
 */
export function useSingleFlight() {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run<T>(task: () => Promise<T>): Promise<T | undefined> {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setBusy(true);
    try {
      return await task();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return { busy, run };
}

/** The gateway's refusal text: its bodies are `{ error, code }` (cloud-api uses `message`). */
function gatewayReason(error: unknown): string {
  const data = (error as { response?: { data?: { error?: unknown } } } | null)?.response?.data;
  if (typeof data?.error === 'string' && data.error) return data.error;
  return extractErrorMessage(error, 'fiskalni servis je odbio zahtev.');
}

/**
 * Outcome for a failed gateway call. A 4xx means the gateway ANSWERED and refused (ineligible,
 * not found): nothing was issued, so say so with its reason. Anything else (no response, 5xx,
 * timeout) is unknown -- the request may have landed.
 */
export function outcomeFromError(
  error: unknown,
  mode: FiscalComplianceMode,
  action: FiscalAction
): FiscalUiOutcome {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  const status = response?.status;
  // The licence lock is a verdict with its own wording; its body's `error` is only 'Locked'.
  const lock = licenceLockOf(error);
  if (lock) return resolveFiscalUiOutcomeForLicenceLock(mode, action, lock);
  // A coded body means the gateway ANSWERED with a verdict (refused, or failed on the first call):
  // nothing will be issued later, so it is never 'retry-later' and never 'unknown'.
  const coded = typeof response?.data?.code === 'string' && status !== undefined && status >= 400;
  if (
    coded ||
    (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)
  ) {
    return {
      kind: 'not-issued',
      message: `Nije izdato: ${gatewayReason(error)}`,
      blocked: false,
    };
  }
  return resolveFiscalUiOutcomeForError(mode, action);
}

/**
 * `outcomeFromError` for a request that follows an earlier one that ended unknown (same advance
 * key, or the same document). A refusal of THIS request (401, 423, a licence lock, ...) says
 * nothing about the earlier one, which may have been issued: any "not issued" or "blocked" answer
 * would be a false claim, so it stays unknown and the earlier warning, and for an advance its key,
 * are kept.
 */
export function outcomeAfterEarlierUnknown(
  error: unknown,
  mode: FiscalComplianceMode,
  action: FiscalAction,
  earlierUnknown: boolean
): FiscalUiOutcome {
  const outcome = outcomeFromError(error, mode, action);
  if (earlierUnknown && (outcome.kind === 'not-issued' || outcome.kind === 'blocked')) {
    return resolveFiscalUiOutcomeForError(mode, action);
  }
  return outcome;
}

/**
 * "Proveri listu" after an unknown copy/storno: re-read the list and say whether a matching
 * document now exists. It cannot prove absence (the gateway may still be retrying), so the
 * not-found text does not claim nothing was issued.
 */
export function useListCheck(
  document: FiscalDocumentListItem,
  kind: 'copy' | 'refund',
  loadList: () => Promise<FiscalDocumentListItem[] | null>
) {
  const flight = useSingleFlight();
  const [result, setResult] = useState<string | null>(null);
  const noun = kind === 'copy' ? 'Kopija' : 'Storno';
  async function check() {
    await flight.run(async () => {
      const list = await loadList();
      if (!list) {
        setResult('Lista se ne može učitati. Pokušajte ponovo.');
        return;
      }
      const found = list.some((d) =>
        kind === 'copy'
          ? d.invoice_type === 'Copy' && d.referent_document_number === document.invoice_number
          : d.id === document.id
            ? !!d.refundedBy
            : d.transaction_type === 'Refund' &&
              d.referent_document_number === document.invoice_number
      );
      setResult(
        found
          ? `${noun} je ${kind === 'copy' ? 'pronađena' : 'pronađen'} u listi.`
          : `${noun} nije ${kind === 'copy' ? 'pronađena' : 'pronađen'} u listi.`
      );
    });
  }
  return { busy: flight.busy, result, check };
}
