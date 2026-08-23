import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { NumericKeypad, TouchButton } from '@/components';
import { useAuthStore } from '@/stores';

type ActiveField = 'code' | 'pin';

const MAX_CODE_LENGTH = 12;
const MAX_PIN_LENGTH = 8;

export function LoginPage() {
  const navigate = useNavigate();
  const { loginWithPin, isLoading, error, clearError } = useAuthStore();
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [activeField, setActiveField] = useState<ActiveField>('code');

  const maxLength = activeField === 'code' ? MAX_CODE_LENGTH : MAX_PIN_LENGTH;

  function handleDigit(digit: string) {
    if (error) clearError();
    if (activeField === 'code') {
      setCode((prev) => (prev.length < maxLength ? prev + digit : prev));
    } else {
      setPin((prev) => (prev.length < maxLength ? prev + digit : prev));
    }
  }

  function handleBackspace() {
    if (activeField === 'code') {
      setCode((prev) => prev.slice(0, -1));
    } else {
      setPin((prev) => prev.slice(0, -1));
    }
  }

  function handleClear() {
    if (activeField === 'code') {
      setCode('');
    } else {
      setPin('');
    }
  }

  async function handleSubmit() {
    if (!code || !pin || isLoading) return;
    try {
      await loginWithPin(code, pin);
      navigate('/orders', { replace: true });
    } catch {
      // Error is already surfaced via the store's `error` field.
    }
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <h1>Ugostiteljski POS</h1>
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
          {isLoading ? 'Prijavljivanje…' : 'Prijava'}
        </TouchButton>
      </div>
    </div>
  );
}
