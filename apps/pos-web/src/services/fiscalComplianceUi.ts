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

/** Outcome when `issueFiscalInvoice` returned a document (the gateway call itself succeeded). */
export function resolveFiscalUiOutcome(
  mode: FiscalComplianceMode,
  document: FiscalDocument
): FiscalUiOutcome {
  if (document.status === 'succeeded') {
    return {
      kind: 'success',
      message: 'Fiskalni račun izdat.',
      invoiceNumber: document.invoice_number,
      verificationUrl: document.verification_url,
      blocked: false,
    };
  }

  if (mode === 'required' && isFiscalGenuinelyFailed(document)) {
    return { kind: 'blocked', message: REQUIRED_TERMINAL_MESSAGE, blocked: true };
  }

  // optional/disabled mode with a genuine failure: not blocking, but nothing will retry it.
  if (isFiscalGenuinelyFailed(document)) {
    return { kind: 'not-issued', message: NOT_ISSUED_MESSAGE, blocked: false };
  }

  // Still retryable (pending / failed_retryable), under any mode -- the worker will retry.
  return { kind: 'retry-later', message: RETRY_LATER_MESSAGE, blocked: false };
}

/** Outcome when the call to `issueFiscalInvoice` itself threw (network/gateway failure). */
export function resolveFiscalUiOutcomeForError(mode: FiscalComplianceMode): FiscalUiOutcome {
  if (mode === 'required') {
    // We don't know whether the gateway will retry this on its own (the call to the gateway
    // itself failed), so under REQUIRED mode we can't assume it's safe -- block rather than
    // silently auto-continuing.
    return { kind: 'blocked', message: REQUIRED_CALL_FAILED_MESSAGE, blocked: true };
  }
  return { kind: 'unknown', message: CALL_FAILED_UNKNOWN_MESSAGE, blocked: false };
}
