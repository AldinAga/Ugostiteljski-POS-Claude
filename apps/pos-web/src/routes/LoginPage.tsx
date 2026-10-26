import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, NumericKeypad, TouchButton } from '@/components';
import { useAuthStore } from '@/stores';
import { useShake } from '@/hooks/useShake';
import { useDeviceLivenessPoll } from '@/hooks/useDeviceLivenessPoll';
import { servedByGateway } from '@/utils/gatewayMode';

type ActiveField = 'code' | 'pin';

const MAX_CODE_LENGTH = 12;
const MAX_PIN_LENGTH = 8;
// Staff PINs are 4 to 6 digits and unique per restaurant.
const MIN_PIN_LENGTH = 4;
const MAX_GATEWAY_PIN_LENGTH = 6;

/**
 * Behind the gateway the till is already a known terminal of one restaurant, so the PIN alone
 * identifies the cashier: one field, one keypad. Outside it the old employee code + PIN form
 * stays (LoginPage below).
 */
function PinOnlyLogin() {
  const navigate = useNavigate();
  const { loginWithPin, isLoading, error, clearError } = useAuthStore();
  const [pin, setPin] = useState('');
  const [cardRef, shake] = useShake<HTMLDivElement>();
  const canSubmit = pin.length >= MIN_PIN_LENGTH && !isLoading;
  // This screen makes no request of its own, so a till revoked while it waits here would never
  // find out; the poll is what brings it back to the code screen within about a heartbeat.
  useDeviceLivenessPoll();

  const handleDigit = useCallback(
    (digit: string) => {
      if (error) clearError();
      setPin((prev) => (prev.length < MAX_GATEWAY_PIN_LENGTH ? prev + digit : prev));
    },
    [error, clearError]
  );
  const handleBackspace = useCallback(() => setPin((prev) => prev.slice(0, -1)), []);
  const handleClear = useCallback(() => setPin(''), []);

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return;
    try {
      await loginWithPin(pin);
      navigate('/tables', { replace: true });
    } catch {
      // The error is already in the store. The PIN is dropped: a refused PIN is not edited, it is
      // typed again, and a lock-out should not leave it sitting on screen.
      setPin('');
      shake();
    }
  }, [canSubmit, loginWithPin, pin, navigate, shake]);

  // A till with a physical keyboard: digits, Backspace, Enter, Escape. Touch is unchanged.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Backspace') {
        event.preventDefault();
        handleBackspace();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        void handleSubmit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        handleClear();
      } else if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        handleDigit(event.key);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleBackspace, handleSubmit, handleClear, handleDigit]);

  return (
    <div className="login-page">
      <div ref={cardRef} className="login-card">
        <Logo className="login-logo" wordmark={false} />
        <h1 className="gradient-heading">Ugostiteljski POS</h1>
        <p>Unesite PIN</p>

        <div className="pin-fields">
          <div className="pin-field pin-field--active" aria-label="PIN">
            <span className="pin-field-label">PIN</span>
            <span className="pin-field-value">{'•'.repeat(pin.length) || '—'}</span>
          </div>
        </div>

        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}

        <NumericKeypad
          onDigit={handleDigit}
          onBackspace={handleBackspace}
          onClear={handleClear}
          disabled={isLoading}
        />

        <TouchButton
          variant="primary"
          size="xl"
          fullWidth
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="login-submit"
        >
          {isLoading && <span className="btn-spinner" aria-hidden="true" />}
          {isLoading ? 'Prijavljivanje…' : 'Prijava'}
        </TouchButton>
      </div>
    </div>
  );
}

export function LoginPage() {
  return servedByGateway() ? <PinOnlyLogin /> : <EmployeeCodeLogin />;
}

function EmployeeCodeLogin() {
  const navigate = useNavigate();
  const { loginWithPin, isLoading, error, clearError } = useAuthStore();
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [activeField, setActiveField] = useState<ActiveField>('code');
  const [cardRef, shake] = useShake<HTMLDivElement>();

  const maxLength = activeField === 'code' ? MAX_CODE_LENGTH : MAX_PIN_LENGTH;

  const handleDigit = useCallback(
    (digit: string) => {
      if (error) clearError();
      if (activeField === 'code') {
        setCode((prev) => (prev.length < maxLength ? prev + digit : prev));
      } else {
        setPin((prev) => (prev.length < maxLength ? prev + digit : prev));
      }
    },
    [error, clearError, activeField, maxLength]
  );

  const handleBackspace = useCallback(() => {
    if (activeField === 'code') {
      setCode((prev) => prev.slice(0, -1));
    } else {
      setPin((prev) => prev.slice(0, -1));
    }
  }, [activeField]);

  const handleClear = useCallback(() => {
    if (activeField === 'code') {
      setCode('');
    } else {
      setPin('');
    }
  }, [activeField]);

  const handleSubmit = useCallback(async () => {
    if (!code || !pin || isLoading) return;
    try {
      await loginWithPin(code, pin);
      navigate('/tables', { replace: true });
    } catch {
      // Error is already surfaced via the store's `error` field.
      shake();
    }
  }, [code, pin, isLoading, loginWithPin, navigate, shake]);

  // The on-screen NumericKeypad is digit-only, built for a touchscreen
  // terminal with no physical keyboard. Employee codes are alphanumeric
  // (seed.ts issues e.g. "EMP003"), so a terminal that DOES have a
  // keyboard attached (or this screen being driven for testing/support)
  // needs a way to enter one -- this listener is additive only, changes
  // nothing about the touch UI, and uppercases letters to match the
  // seeded code format.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Backspace') {
        event.preventDefault();
        handleBackspace();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        handleSubmit();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        handleClear();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        setActiveField((prev) => (prev === 'code' ? 'pin' : 'code'));
        return;
      }
      if (event.key.length === 1 && /[a-zA-Z0-9]/.test(event.key)) {
        event.preventDefault();
        handleDigit(event.key.toUpperCase());
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleBackspace, handleSubmit, handleClear, handleDigit]);

  return (
    <div className="login-page">
      <div ref={cardRef} className="login-card">
        <Logo className="login-logo" wordmark={false} />
        <h1 className="gradient-heading">Ugostiteljski POS</h1>
        <p>Unesite šifru zaposlenog i PIN</p>

        <div className="pin-fields">
          <button
            type="button"
            className={`pin-field ${activeField === 'code' ? 'pin-field--active' : ''}`}
            onClick={() => setActiveField('code')}
          >
            <span className="pin-field-label">Šifra zaposlenog</span>
            <span className="pin-field-value">{code || '—'}</span>
          </button>
          <button
            type="button"
            className={`pin-field ${activeField === 'pin' ? 'pin-field--active' : ''}`}
            onClick={() => setActiveField('pin')}
          >
            <span className="pin-field-label">PIN</span>
            <span className="pin-field-value">{'•'.repeat(pin.length) || '—'}</span>
          </button>
        </div>

        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}

        <NumericKeypad
          onDigit={handleDigit}
          onBackspace={handleBackspace}
          onClear={handleClear}
          disabled={isLoading}
        />

        <TouchButton
          variant="primary"
          size="xl"
          fullWidth
          disabled={!code || !pin || isLoading}
          onClick={handleSubmit}
          className="login-submit"
        >
          {isLoading && <span className="btn-spinner" aria-hidden="true" />}
          {isLoading ? 'Prijavljivanje…' : 'Prijava'}
        </TouchButton>
      </div>
    </div>
  );
}
