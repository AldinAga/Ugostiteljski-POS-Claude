import { licenceLockHeadline, type LicenceLock } from '@/utils/licenceLock';
import type { FiscalComplianceMode, FiscalDocument } from './fiscal';

/**
 * Pure decision logic for how PaymentPage must react to a fiscal issuance outcome, split out
 * of the component so the fail-closed-vs-fail-open branching can be unit tested without a DOM
 * renderer.
 *
 * `blocked` reflects Phase 5 spec §6/16/86/113/147-148 (`fiscal_compliance_mode`): only
 * `required` mode combined with a *genuine* (terminal, or call-level) failure blocks. Anything
 * still retryable (`pending` / `failed_retryable`) — even under `required` mode — is not a
 * block, since the gateway's own worker may still fiscalize it. `optional`/`disabled` never
 * block, matching pre-existing dev-safe behavior.
 */
export type FiscalUiOutcome =
  | {
      kind: 'success';
      message: string;
      invoiceNumber: string | null;
      verificationUrl: string | null;
      blocked: false;
    }
  // retry-later: the gateway worker will still issue it. not-issued: terminal, nothing retries it.
  // unknown: the till->gateway call failed, so the till cannot tell whether a document exists.
  // PaymentPage renders all three the same (warning, not blocking, auto-continue).
  | { kind: 'retry-later'; message: string; blocked: false }
  | { kind: 'not-issued'; message: string; blocked: false }
  | { kind: 'unknown'; message: string; blocked: false }
  | { kind: 'blocked'; message: string; blocked: true };

/** A fiscal document is only "genuinely failed" (won't fix itself via background retry) once
 * it reaches failed_terminal. `pending`/`failed_retryable` are still being retried by the
 * gateway's worker. */
export function isFiscalGenuinelyFailed(document: FiscalDocument): boolean {
  return document.status === 'failed_terminal';
}

const REQUIRED_TERMINAL_MESSAGE =
  'Fiskalizacija nije uspela, a fiskalni izlaz je OBAVEZAN za ovu lokaciju. Uplata je evidentirana, ali račun NIJE fiskalizovan — potreban je ručni pokušaj ili intervencija supervizora.';

const REQUIRED_CALL_FAILED_MESSAGE =
  'Fiskalizacija trenutno nije dostupna, a fiskalni izlaz je OBAVEZAN za ovu lokaciju. Uplata je evidentirana, ali račun NIJE fiskalizovan — potreban je ručni pokušaj ili intervencija supervizora.';

const RETRY_LATER_MESSAGE = 'Fiskalni račun će biti izdat naknadno.';

// A terminal document is never retried by the worker, so under optional/disabled mode the till
// must not promise a later invoice (see RETRY_LATER_MESSAGE, which is only true while it retries).
const NOT_ISSUED_MESSAGE = 'Fiskalni račun nije izdat. Izdajte ga ručno.';

// Nothing retries the till->gateway call. If the request landed before the failure (timeout,
// 5xx) the gateway already holds a pending document its worker will issue, so a manual issue
// could duplicate it; if it never landed, nothing will issue it. Hence: unknown, check first.
const CALL_FAILED_UNKNOWN_MESSAGE =
  'Ne znamo da li je fiskalni račun izdat, jer veza sa fiskalnim servisom nije uspela. Uplata je evidentirana. Proverite da li je račun izdat pre nego što ga izdate ručno.';

/**
 * Which till flow produced the document. Only the wording (and whether 'required' mode may
 * block) depends on it; the `kind` union is shared so every screen reacts the same way.
 */
export type FiscalAction = 'sale' | 'refund' | 'copy' | 'advance';

const ACTION_MESSAGES: Record<
  Exclude<FiscalAction, 'sale'>,
  { success: string; retryLater: string; notIssued: string; unknown: string }
> = {
  refund: {
    success: 'Storno račun izdat.',
    // "Do not refund again": the storno is registered and the worker issues it, so the cashier
    // must not read a pending storno as a failed one and start a second.
    retryLater: 'Storno će biti izdat naknadno. Ne storniraj ponovo.',
    notIssued: 'Storno nije izdat. Obavestite supervizora.',
    unknown:
      'Ne znamo da li je storno izdat, jer veza sa fiskalnim servisom nije uspela. Proverite listu računa pre nego što pokušate ponovo.',
  },
  copy: {
    success: 'Kopija izdata.',
    retryLater: 'Kopija će biti izdata naknadno.',
    notIssued: 'Kopija nije izdata.',
    unknown:
      'Ne znamo da li je kopija izdata, jer veza sa fiskalnim servisom nije uspela. Proverite listu računa pre nego što pokušate ponovo.',
  },
  advance: {
    success: 'Avansni račun izdat.',
    retryLater: 'Avans će biti fiskalizovan naknadno.',
    notIssued: 'Avansni račun nije izdat.',
    unknown:
      'Ne znamo da li je avansni račun izdat, jer veza sa fiskalnim servisom nije uspela. Proverite listu računa pre nego što pokušate ponovo.',
  },
};

// The sale wording says the payment is recorded; that is false for an advance, so it has its own.
const ADVANCE_REQUIRED_TERMINAL_MESSAGE =
  'Avansni račun NIJE fiskalizovan, a fiskalni izlaz je OBAVEZAN za ovu lokaciju. Obavestite supervizora pre nego što primite novac.';

/**
 * Only a sale closing and an advance (money taken, the customer would hold no receipt) may block
 * under 'required' mode. A refund or copy has nothing to block: it shows the honest state.
 */
function mayBlock(action: FiscalAction): boolean {
  return action === 'sale' || action === 'advance';
}

/** Outcome when `issueFiscalInvoice` returned a document (the gateway call itself succeeded). */
export function resolveFiscalUiOutcome(
  mode: FiscalComplianceMode,
  document: FiscalDocument,
  action: FiscalAction = 'sale'
): FiscalUiOutcome {
  const text = action === 'sale' ? null : ACTION_MESSAGES[action];

  if (document.status === 'succeeded') {
    return {
      kind: 'success',
      message: text?.success ?? 'Fiskalni račun izdat.',
      invoiceNumber: document.invoice_number,
      verificationUrl: document.verification_url,
      blocked: false,
    };
  }

  if (mode === 'required' && mayBlock(action) && isFiscalGenuinelyFailed(document)) {
    return {
      kind: 'blocked',
      message: action === 'advance' ? ADVANCE_REQUIRED_TERMINAL_MESSAGE : REQUIRED_TERMINAL_MESSAGE,
      blocked: true,
    };
  }

  // optional/disabled mode with a genuine failure: not blocking, but nothing will retry it.
  if (isFiscalGenuinelyFailed(document)) {
    return { kind: 'not-issued', message: text?.notIssued ?? NOT_ISSUED_MESSAGE, blocked: false };
  }

  // Still retryable (pending / failed_retryable), under any mode -- the worker will retry.
  return { kind: 'retry-later', message: text?.retryLater ?? RETRY_LATER_MESSAGE, blocked: false };
}

/** Outcome when the call to `issueFiscalInvoice` itself threw (network/gateway failure). */
export function resolveFiscalUiOutcomeForError(
  mode: FiscalComplianceMode,
  action: FiscalAction = 'sale'
): FiscalUiOutcome {
  // Only closing a sale blocks on a call that threw. For refund, copy and advance the answer is
  // 'unknown' in EVERY mode: it must offer a retry (an advance retry reuses its key, so it cannot
  // duplicate), and the sale wording ("Uplata je evidentirana") would be false for them.
  if (mode === 'required' && action === 'sale') {
    // We don't know whether the gateway will retry this on its own (the call to the gateway
    // itself failed), so under REQUIRED mode we can't assume it's safe -- block rather than
    // silently auto-continuing.
    return { kind: 'blocked', message: REQUIRED_CALL_FAILED_MESSAGE, blocked: true };
  }
  const text = action === 'sale' ? null : ACTION_MESSAGES[action];
  return { kind: 'unknown', message: text?.unknown ?? CALL_FAILED_UNKNOWN_MESSAGE, blocked: false };
}

/**
 * Outcome when the gateway answered 423 (its licence lock refused the document). Unlike a call
 * that threw, this is a verdict: nothing was issued and nothing will be, so it is never 'unknown'
 * and never promises a later receipt. The text says WHY (expired vs cancelled, from plainExpiry),
 * not the gateway's technical label. Under 'required' a sale or advance still blocks, which keeps
 * the retry button up for after the licence is renewed.
 */
export function resolveFiscalUiOutcomeForLicenceLock(
  mode: FiscalComplianceMode,
  action: FiscalAction,
  lock: LicenceLock
): FiscalUiOutcome {
  const headline = licenceLockHeadline(lock);
  // Sale and advance go through POST /fiscal/invoices, which the lock lets through when
  // close_order is on the list and the fiscal service then decides (requestedAction
  // 'create_fiscal'). Without it (an operator list that leaves close_order out) the lock refuses
  // BEFORE the service runs, so a receipt that was issued earlier was never looked up: "not
  // issued" would be a claim nobody checked, and a manual receipt after it a duplicate.
  const refusedBeforeCheck =
    mayBlock(action) && lock.source === 'gateway' && lock.requestedAction !== 'create_fiscal';
  if (refusedBeforeCheck) {
    const message = `${headline} Zahtev je odbijen pre provere, pa ne znamo da li je fiskalni račun već izdat. Proverite listu računa pre nego što ga izdate ručno.`;
    if (mode === 'required' && action === 'sale')
      return { kind: 'blocked', message, blocked: true };
    return { kind: 'unknown', message, blocked: false };
  }
  const message = `${headline} Fiskalni račun nije izdat.`;
  if (mode === 'required' && mayBlock(action)) return { kind: 'blocked', message, blocked: true };
  return { kind: 'not-issued', message, blocked: false };
}
