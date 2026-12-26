import { useState } from 'react';
import { TouchButton } from '@/components';
import {
  requestStornoApproval,
  resendFiscalInvoice,
  StornoApprovalError,
  type FiscalDocumentListItem,
} from '@/services/fiscal';
import { clearApprovalAssertion, setApprovalAssertion } from '@/utils/approvalAssertion';
import { formatMinor } from '@/utils/money';
import { DialogShell } from './DialogShell';
import { useSingleFlight } from './fiscalFlow';

interface ResendDialogProps {
  document: FiscalDocumentListItem;
  currency: string;
  employeeId: string | undefined;
  /** `queued`: the gateway took it back into the queue (re-read the list). */
  onClose(queued: boolean): void;
}

function gatewayMessage(error: unknown): string {
  const data = (error as { response?: { data?: { error?: unknown } } } | null)?.response?.data;
  return typeof data?.error === 'string' && data.error
    ? data.error
    : 'Račun nije vraćen u red. Pokušajte ponovo ili obavestite supervizora.';
}

/**
 * No answer at all (the connection dropped) or a server error: the gateway may have put the
 * receipt back in the queue before the answer got lost, so "it did not work" would be a guess.
 */
function outcomeUnknown(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === undefined || status >= 500;
}

const UNKNOWN_MESSAGE =
  'Nije potvrđeno da je račun vraćen u red. Zatvorite i proverite status računa u listi pre nego što pokušate ponovo.';

/**
 * Sends a receipt that gave up (the PFR never took it) back to the queue. A supervisor's PIN is
 * always required, and the screen says what a wrong tap costs: if the device DID issue the receipt
 * earlier, a resend can be a second one on the books, so it must be checked on the device first.
 * The tap does not send anything itself; the gateway worker sends the same document.
 */
export function ResendDialog({ document, currency, employeeId, onClose }: ResendDialogProps) {
  const flight = useSingleFlight();
  const [pin, setPin] = useState('');
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);
  // The answer was lost: it may or may not be queued. Nothing more is sent from here; the list is
  // re-read on close and shows the truth.
  const [unknown, setUnknown] = useState(false);
  const settled = queued || unknown;
  const amount = formatMinor(document.total_amount_minor, currency);
  const when = new Date(document.created_at).toLocaleString('sr-RS');
  const ready = !!employeeId && checked && pin.length >= 4 && !settled;

  async function handleResend() {
    if (!ready) return;
    await flight.run(async () => {
      setError(null);
      const typed = pin;
      setPin('');
      try {
        setApprovalAssertion(await requestStornoApproval(typed, document.id));
      } catch (e) {
        // Nothing reached the gateway: the PIN may be typed again.
        setError(e instanceof StornoApprovalError ? e.message : 'Odobrenje nije uspelo.');
        return;
      }
      try {
        await resendFiscalInvoice(document.id, employeeId as string);
        setQueued(true);
      } catch (e) {
        if (outcomeUnknown(e)) {
          setUnknown(true);
          setError(UNKNOWN_MESSAGE);
        } else {
          setError(gatewayMessage(e));
        }
      } finally {
        clearApprovalAssertion();
      }
    });
  }

  return (
    <DialogShell
      label="Ponovno slanje računa"
      onEscape={flight.busy ? undefined : () => onClose(settled)}
    >
      <div className="modal-card item-dialog">
        <div className="item-dialog-head">
          <h2 className="modal-title">Ponovno slanje računa</h2>
        </div>
        <div className="item-dialog-body">
          <p>
            Račun od {when}, iznos {amount}, nije fiskalizovan. Vraćate ga u red za slanje; šalje se
            isti račun, ne novi.
          </p>
          {!settled && (
            <>
              <div className="banner banner--warning" role="alert">
                Proverite na PFR uređaju da račun nije već izdat. Ako jeste, ne šaljite ga ponovo.
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={flight.busy}
                  onChange={(e) => setChecked(e.target.checked)}
                />{' '}
                Proverio sam na uređaju: račun nije izdat
              </label>
              <label>
                <span>Unesite PIN supervizora</span>
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  aria-label="PIN supervizora"
                  maxLength={12}
                  value={pin}
                  disabled={flight.busy}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                />
              </label>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          {flight.busy && <p role="status">Vraćanje u red…</p>}
          {queued && (
            <p role="status">
              Račun je vraćen u red i šalje se sam. Proverite listu za koji minut.
            </p>
          )}
        </div>
        <div className="modal-actions item-dialog-actions">
          <TouchButton
            variant="secondary"
            size="lg"
            disabled={flight.busy}
            onClick={() => onClose(settled)}
          >
            {settled ? 'Zatvori' : 'Odustani'}
          </TouchButton>
          {!settled && (
            <TouchButton
              variant="danger"
              size="lg"
              disabled={flight.busy || !ready}
              onClick={() => void handleResend()}
            >
              Pošalji ponovo
            </TouchButton>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
