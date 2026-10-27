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
  onCancel(): void;
}

/** Enough for any real opening float (9 999 999 RSD) without letting the display overflow. */
const MAX_DINAR_DIGITS = 7;

const NO_PERMISSION = 'Nemate dozvolu da otvorite smenu. Pozovite menadžera.';

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  return (error as { response?: { status?: number } }).response?.status;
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
  onCancel,
}: OpenCashSessionDialogProps) {
  // Entered in whole dinars, like a cashier counts the drawer; sent in minor units.
  const [digits, setDigits] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
        // A 2xx without the shift's id cannot be told apart from a shift that was not opened.
        setError('Otvaranje smene nije potvrđeno. Pritisnite „Proveri ponovo” ili pokušajte opet.');
        return;
      }
      onOpened(session.id);
    } catch (err) {
      setError(
        statusOf(err) === 403
          ? NO_PERMISSION
          : `Smena nije otvorena: ${extractErrorMessage(err, 'nepoznata greška')}`
      );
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
          <TouchButton
            variant="primary"
            size="lg"
            onClick={() => void handleOpen()}
            disabled={submitting}
          >
            {submitting ? 'Otvaranje…' : 'Otvori smenu'}
          </TouchButton>
        </div>
      </div>
    </div>
  );
}
