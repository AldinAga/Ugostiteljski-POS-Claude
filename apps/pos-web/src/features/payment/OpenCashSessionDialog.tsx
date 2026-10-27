import { useRef, useState } from 'react';
import { apiClient } from '@/api/client';
import { NumericKeypad, TouchButton } from '@/components';
import { extractErrorMessage } from '@/utils/errors';
import { formatMinor } from '@/utils/money';

interface OpenCashSessionDialogProps {
  tenantId: string;
  locationId: string;
  employeeId?: string;
  currency: string;
  /** Called with the id of the shift the cloud just opened. */
  onOpened(sessionId: string): void;
  /**
   * The location's shift is (or may already be) open, but not by this call: re-read it instead
   * of opening another. Used for the cloud's 409 CASH_SESSION_ALREADY_OPEN and from the
   * "Proveri ponovo" offered after an outcome this dialog cannot know.
   */
  onRecheck(): void;
  onCancel(): void;
}

/** Enough for any real opening float (9 999 999 RSD) without letting the display overflow. */
const MAX_DINAR_DIGITS = 7;

const NO_PERMISSION = 'Nemate dozvolu da otvorite smenu. Pozovite menadžera.';
// ModuleGuard's 403s ("Module 'cash' is disabled…", "No licence…") are not a role problem: a
// manager could not fix them either.
const MODULE_OFF = 'Gotovinska kasa nije uključena za ovaj lokal. Obratite se vlasniku.';
const OUTCOME_UNKNOWN =
  'Nije poznato da li je smena otvorena (veza je prekinuta pre odgovora). ' +
  'Pritisnite „Proveri ponovo” pre novog pokušaja.';

interface HttpFailure {
  status?: number;
  data?: { code?: string; message?: string | string[] };
}

function responseOf(error: unknown): HttpFailure | undefined {
  if (!error || typeof error !== 'object') return undefined;
  return (error as { response?: HttpFailure }).response;
}

type Failure =
  { kind: 'already_open' } | { kind: 'unknown' } | { kind: 'refused'; message: string };

/**
 * Sorts a failed open into what the cashier can do next. "Unknown" is anything where the request
 * may have reached the cloud and committed — no response at all, or a 5xx — because telling the
 * cashier "not opened" there invites the second press this dialog exists to prevent.
 */
function classify(error: unknown): Failure {
  const response = responseOf(error);
  if (!response || response.status === undefined || response.status >= 500) {
    return { kind: 'unknown' };
  }
  if (response.status === 409 && response.data?.code === 'CASH_SESSION_ALREADY_OPEN') {
    return { kind: 'already_open' };
  }
  if (response.status === 403) {
    const message = String(response.data?.message ?? '');
    return {
      kind: 'refused',
      message: /^(Module '|No licence)/.test(message) ? MODULE_OFF : NO_PERMISSION,
    };
  }
  return {
    kind: 'refused',
    message: `Smena nije otvorena: ${extractErrorMessage(error, 'nepoznata greška')}`,
  };
}

/**
 * Opens a cash shift from the till itself. Before this the only way to open one was the owner
 * app, so a cashier facing "Nema otvorene smene" on the payment screen had no way forward.
 *
 * It calls the same cloud route the owner app does (POST /payments/cash-sessions, permission
 * `cash_shifts.open`) through apiClient, which behind the gateway goes over its /api/backend
 * proxy like the shift lookup already does — there is no second, local path for shifts. The
 * dialog only reports the shift open once the cloud has answered with its id: a failure keeps
 * the dialog up with the reason, never a pretend-open shift.
 */
export function OpenCashSessionDialog({
  tenantId,
  locationId,
  employeeId,
  currency,
  onOpened,
  onRecheck,
  onCancel,
}: OpenCashSessionDialogProps) {
  // Entered in whole dinars, like a cashier counts the drawer; sent in minor units.
  const [digits, setDigits] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // After an outcome nobody knows, the primary action becomes a re-check, not another open.
  const [mustRecheck, setMustRecheck] = useState(false);
  // Synchronous latch: a double tap must not open two shifts (see QuantityModal for the race).
  const inFlight = useRef(false);
  const openingFloatMinor = (digits === '' ? 0 : Number(digits)) * 100;

  async function handleOpen() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const session = await apiClient.post<{ id?: string }>('/payments/cash-sessions', {
        tenantId,
        locationId,
        ...(employeeId ? { employeeId } : {}),
        openingFloatMinor,
        currency,
      });
      if (!session?.id) {
        // A 2xx without the shift's id: the cloud took the request, so the shift may be open.
        setError(OUTCOME_UNKNOWN);
        setMustRecheck(true);
        return;
      }
      onOpened(session.id);
    } catch (err) {
      const failure = classify(err);
      if (failure.kind === 'already_open') {
        // Another till or the owner app opened it first: that is the shift the cashier wanted.
        onRecheck();
        return;
      }
      if (failure.kind === 'unknown') {
        setError(OUTCOME_UNKNOWN);
        setMustRecheck(true);
        return;
      }
      setError(failure.message);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Otvori smenu">
      <div className="modal-card open-shift-dialog">
        <h2 className="modal-title">Otvori smenu</h2>
        <p className="modal-subtitle">Početni iznos u kasi</p>
        <div className="quantity-display open-shift-dialog__amount" aria-live="polite">
          {formatMinor(openingFloatMinor, currency)}
        </div>
        <NumericKeypad
          disabled={submitting}
          onDigit={(digit) =>
            setDigits((prev) => {
              if (prev === '' && digit === '0') return prev;
              return prev.length < MAX_DINAR_DIGITS ? prev + digit : prev;
            })
          }
          onBackspace={() => setDigits((prev) => prev.slice(0, -1))}
          onClear={() => setDigits('')}
        />
        {error && (
          <div className="banner banner--error" role="alert">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <TouchButton variant="secondary" size="lg" onClick={onCancel} disabled={submitting}>
            Otkaži
          </TouchButton>
          {mustRecheck ? (
            <TouchButton variant="primary" size="lg" onClick={onRecheck}>
              Proveri ponovo
            </TouchButton>
          ) : (
            <TouchButton
              variant="primary"
              size="lg"
              onClick={() => void handleOpen()}
              disabled={submitting}
            >
              {submitting ? 'Otvaranje…' : 'Otvori smenu'}
            </TouchButton>
          )}
        </div>
      </div>
    </div>
  );
}
