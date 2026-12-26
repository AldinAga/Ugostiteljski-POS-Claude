import { useEffect, useId, useRef, useState } from 'react';
import { managerPinApi } from '@/api/endpoints';
import { cloudFailureMessage, PIN_CLOUD_UNREACHABLE_MESSAGE } from '@/utils/deviceRejected';
import { isGatewayLock, licenceLockOf, licenceLockMessage } from '@/utils/licenceLock';
import { useKDSStore } from '@/stores/kdsStore';
import styles from './ManagerPinDialog.module.css';

export const PIN_REFUSED_MESSAGE = 'Ovaj PIN nema dozvolu za ovu radnju.';
// The PIN guards changing the station and unpairing, never finishing orders, so on an expiry the
// dialog says this action is locked while the banner behind it keeps promising reading and finishing.
export const PIN_LICENCE_EXPIRED_MESSAGE =
  'Licenca je istekla, ova radnja nije moguća. Pregled i završavanje postojećih narudžbi i dalje rade.';
const PIN_CHECK_FAILED_MESSAGE = 'Provera PIN-a nije uspela. Pokušajte ponovo.';
const MAX_PIN_LENGTH = 12;
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

interface Props {
  /** What the PIN is asked for, e.g. "Promeni stanicu". */
  title: string;
  /** Called once the cloud says this PIN belongs to a manager. */
  onAllowed: () => void;
  onCancel: () => void;
}

/** Keeps Tab inside the dialog: from the last control it goes to the first, and back. */
function trapTab(event: React.KeyboardEvent<HTMLFormElement>) {
  // One plain selector, then filter: jsdom 29 returns a `:not(:disabled)` selector list grouped by
  // selector instead of in document order, which made "first" and "last" the wrong controls.
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')
  ).filter((control) => !control.disabled);
  const first = items[0];
  const last = items[items.length - 1];
  if (!first || !last) return;
  const active = document.activeElement;
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Asks a manager's PIN before a sensitive action on the kitchen screen. It only asks the cloud
 * "is this a manager?" (POST /employees/verify-manager-pin); no session is created here, because
 * a kitchen screen has no staff login. The answer is never kept: the next action asks again.
 */
export function ManagerPinDialog({ title, onAllowed, onCancel }: Props) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    // Hand focus back to what opened the dialog, so a keyboard user is not sent to the page top.
    return () => opener?.focus?.();
  }, []);

  const append = (digit: string) => {
    setError(null);
    setPin((prev) => (prev.length < MAX_PIN_LENGTH ? prev + digit : prev));
  };

  const submit = async () => {
    if (!pin || checking) return;
    setChecking(true);
    setError(null);
    try {
      const { allowed } = await managerPinApi.verify(pin);
      if (allowed) {
        onAllowed();
        return;
      }
      setError(PIN_REFUSED_MESSAGE);
      setPin('');
    } catch (err) {
      // A locked terminal says how long to wait; the server's wording is already Serbian.
      const response = (err as { response?: { status?: number; data?: unknown } })?.response;
      const data = response?.data as
        | { code?: string; message?: string; error?: { code?: string; message?: string } }
        | undefined;
      const locked = response?.status === 429;
      const message = data?.message ?? data?.error?.message;
      const licenceLock = licenceLockOf(err);
      // verify-manager-pin is not on the gateway's allowlist, so its 423 is no board verdict: it
      // locks as the cloud's (the status read lifts it) and keeps an existing gateway lock's mark.
      // A cloud 402 is the cloud's verdict and takes the mark off, as everywhere else.
      if (licenceLock)
        useKDSStore
          .getState()
          .lockLicence(
            licenceLock,
            isGatewayLock(err) && useKDSStore.getState().licenceLockFromGateway
          );
      setError(
        licenceLock
          ? licenceLock === 'expired'
            ? PIN_LICENCE_EXPIRED_MESSAGE
            : licenceLockMessage(licenceLock, false)
          : locked && message
            ? message
            : (cloudFailureMessage(err, PIN_CLOUD_UNREACHABLE_MESSAGE) ?? PIN_CHECK_FAILED_MESSAGE)
      );
      setPin('');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className={styles.backdrop} role="presentation">
      <form
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !checking) onCancel();
          if (event.key === 'Tab') trapTab(event);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className={styles.title}>
          {title}
        </h2>
        <p className={styles.lead}>Unesite PIN menadžera.</p>

        <input
          ref={inputRef}
          className={styles.pin}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          aria-label="PIN menadžera"
          maxLength={MAX_PIN_LENGTH}
          value={pin}
          disabled={checking}
          onChange={(event) => {
            setError(null);
            setPin(event.target.value.replace(/\D/g, ''));
          }}
        />

        <div className={styles.keypad} role="group" aria-label="Brojevi">
          {KEYS.map((key) => (
            <button
              key={key}
              type="button"
              className={styles.key}
              disabled={checking}
              onClick={() => append(key)}
            >
              {key}
            </button>
          ))}
          <button
            type="button"
            className={styles.key}
            disabled={checking}
            aria-label="Obriši cifru"
            onClick={() => setPin((prev) => prev.slice(0, -1))}
          >
            ⌫
          </button>
          <button
            type="button"
            className={styles.key}
            disabled={checking}
            onClick={() => append('0')}
          >
            0
          </button>
        </div>

        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}

        <div className={styles.actions}>
          <button type="button" className={styles.cancel} onClick={onCancel}>
            Otkaži
          </button>
          <button type="submit" className={styles.confirm} disabled={!pin || checking}>
            Potvrdi
          </button>
        </div>
      </form>
    </div>
  );
}
