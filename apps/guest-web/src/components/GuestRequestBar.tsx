import { useEffect } from 'react';
import {
  buttonLabel,
  hasOpenRequest,
  phaseOf,
  useGuestRequestStore,
  type GuestRequestType,
} from '@/stores/guestRequests';

const TYPES: GuestRequestType[] = ['call_waiter', 'request_bill'];
const POLL_MS = 10_000;

/**
 * Sticky footer with the two guest-request buttons. Guests have no WebSocket, so
 * status comes from polling, and only while a request is open, which is the
 * only time the answer can change without the guest doing anything.
 */
export function GuestRequestBar() {
  const state = useGuestRequestStore();
  const anyOpen = hasOpenRequest(state);

  useEffect(() => {
    void useGuestRequestStore.getState().refresh();
  }, []);

  useEffect(() => {
    if (!anyOpen) return;
    const timer = setInterval(() => void useGuestRequestStore.getState().refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyOpen]);

  return (
    <div className="guest-request-bar" role="group" aria-label="Pozovite osoblje">
      {TYPES.map((type) => {
        const phase = phaseOf(state, type);
        const error = state.errors[type];
        return (
          <div key={type} className="guest-request-slot">
            <button
              type="button"
              className={`guest-request-button guest-request-button--${phase}`}
              disabled={phase === 'sending' || phase === 'open'}
              aria-busy={phase === 'sending'}
              onClick={() => void state.send(type)}
              aria-live="polite"
            >
              {buttonLabel(type, phase)}
            </button>
            {error && (
              <p className="guest-request-error" role="alert">
                {error}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
