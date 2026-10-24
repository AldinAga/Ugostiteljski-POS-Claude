import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, NumericKeypad, TouchButton } from '@/components';
import { usePairingStore } from '@/stores';
import { useShake } from '@/hooks/useShake';
import { config } from '@/utils/config';

// Where an operator mints the code this screen asks for (site-gateway's /admin page).
const PAIRING_ADMIN_URL = `${config.gateway.baseUrl.replace(/\/+$/, '')}/admin`;

/**
 * Terminal pairing — the screen BEFORE the front door.
 *
 * pos-web cannot function unpaired: orders, payments, printing and fiscalization all go through
 * the Site Gateway, and every gateway route is now behind a default-deny device-auth hook. So
 * this screen is blocking by design (see PairingGuard in App.tsx) rather than a settings page
 * someone might never visit.
 *
 * The code is exactly 6 digits (gateway schema: `^[0-9]{6}$`), so the on-screen keypad is the
 * whole input — no text field, no keyboard, nothing to mis-tap. Submit stays disabled until all
 * six are in, which makes a short code impossible to send and therefore impossible to waste a
 * rate-limit slot on.
 */

const CODE_LENGTH = 6;

export function PairingPage() {
  const navigate = useNavigate();
  const { pair, isPaired, isSubmitting, error, errorKind, retryAfterSeconds, clearError } =
    usePairingStore();
  const [code, setCode] = useState('');
  const [cardRef, shake] = useShake<HTMLDivElement>();
  // Counts down a 429 so the button re-enables on its own. A cashier must never be left
  // guessing whether the terminal is broken or just waiting.
  const [waitSeconds, setWaitSeconds] = useState(0);

  useEffect(() => {
    if (errorKind === 'rate-limited' && retryAfterSeconds) {
      setWaitSeconds(retryAfterSeconds);
    }
  }, [errorKind, retryAfterSeconds]);

  useEffect(() => {
    if (waitSeconds <= 0) return;
    const timer = setTimeout(() => setWaitSeconds((prev) => prev - 1), 1000);
    return () => clearTimeout(timer);
  }, [waitSeconds]);

  // An already-paired terminal has no business here (e.g. a bookmarked /pairing, or a second tab
  // that paired first). Redirect rather than offering to burn a fresh code.
  useEffect(() => {
    if (isPaired) navigate('/', { replace: true });
  }, [isPaired, navigate]);

  const isWaiting = waitSeconds > 0;
  const canSubmit = code.length === CODE_LENGTH && !isSubmitting && !isWaiting;

  function handleDigit(digit: string) {
    if (error && !isWaiting) clearError();
    setCode((prev) => (prev.length < CODE_LENGTH ? prev + digit : prev));
  }

  async function handleSubmit() {
    if (!canSubmit) return;
    const ok = await pair(code);
    if (ok) {
      navigate('/', { replace: true });
    } else {
      // The code is single-use on the gateway even when redemption fails validation, and a
      // half-remembered code re-submitted is just another rate-limit slot spent. Clear it so the
      // next attempt is a deliberate re-entry of a freshly issued code.
      setCode('');
      shake();
    }
  }

  return (
    <div className="login-page">
      <div ref={cardRef} className="login-card">
        <Logo className="login-logo" wordmark={false} />
        <h1 className="gradient-heading">Povezivanje terminala</h1>
        <p>Unesite šestocifreni kod sa Gateway uređaja</p>

        <div className="pin-fields">
          <div className="pin-field pin-field--active pin-field--code">
            <span className="pin-field-label">Kod za povezivanje</span>
            <span className="pin-field-value">
              {code.padEnd(CODE_LENGTH, '·').split('').join(' ')}
            </span>
          </div>
        </div>

        {error && (
          <div className="form-error" role="alert">
            {error}
            {isWaiting && ` (${waitSeconds} s)`}
          </div>
        )}

        <NumericKeypad
          onDigit={handleDigit}
          onBackspace={() => setCode((prev) => prev.slice(0, -1))}
          onClear={() => setCode('')}
          disabled={isSubmitting}
        />

        <TouchButton
          variant="primary"
          size="xl"
          fullWidth
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="login-submit"
        >
          {isSubmitting && <span className="btn-spinner" aria-hidden="true" />}
          {isSubmitting ? 'Povezivanje…' : 'Poveži terminal'}
        </TouchButton>

        <p className="pairing-hint">
          Nemate kod? Napravite ga na stranici „Povezivanje uređaja“:{' '}
          <a href={PAIRING_ADMIN_URL} target="_blank" rel="noreferrer">
            {PAIRING_ADMIN_URL.replace(/^https?:\/\//, '')}
          </a>
        </p>
      </div>
    </div>
  );
}
