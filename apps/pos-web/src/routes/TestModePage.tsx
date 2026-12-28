import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, TouchButton } from '@/components';
import { DemoChip } from '@/components/DemoChip';
import { useReceiptModeStore } from '@/stores/receiptMode';
import {
  readReceiptMode,
  setTrainingMode,
  trainingModeErrorMessage,
  type ReceiptMode,
} from '@/services/fiscal';

/**
 * "Test režim": the owner switches the location's fiscal test (training) mode on or off. While it
 * is on, closed bills are test bills and none goes to the PFR, so switching it ON asks first.
 * The gateway decides everything (who may, and whether a real receipt closes the door for good);
 * this screen only asks, shows the answer and says in plain words why it was refused.
 */
export function TestModePage() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<ReceiptMode | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A ref as well as state: two taps in one frame both read the same state, only one reads the ref.
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    const read = await readReceiptMode();
    setLoadFailed(read === null);
    if (read) {
      setMode(read);
      useReceiptModeStore.getState().apply(read);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function change(enabled: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await setTrainingMode(enabled);
      setMode(next);
      useReceiptModeStore.getState().apply(next);
      setConfirming(false);
    } catch (e) {
      setError(trainingModeErrorMessage(e));
      setConfirming(false);
      // After a failed switch the state is not known (it may have gone through, or a real receipt
      // may have closed the door): show nothing as fact until a fresh read says so.
      setMode(null);
      void load();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const on = mode?.trainingMode === true;
  const closedForGood = mode?.trainingAvailable === false && !on;

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <div className="pos-header-brand">
          <button
            type="button"
            className="back-button"
            onClick={() => navigate('/tables')}
            aria-label="Nazad na izbor stola"
          >
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M15 6l-6 6 6 6"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <Logo wordmark={false} />
          <h1>
            <span className="gradient-heading">Test režim</span>
          </h1>
          <DemoChip />
          {on && (
            <span className="demo-chip" role="status">
              TEST REŽIM
            </span>
          )}
        </div>
      </header>
      <div className="pos-scroll">
        {loadFailed && (
          <div className="banner banner--warning" role="alert">
            Stanje test režima nije poznato: ne može se pročitati. Proverite vezu sa gatewayom.{' '}
            <TouchButton variant="secondary" size="sm" onClick={() => void load()}>
              Pokušaj ponovo
            </TouchButton>
          </div>
        )}
        {error && (
          <div className="banner banner--warning" role="alert">
            {error}
          </div>
        )}
        {mode && (
          <section aria-label="Stanje test režima">
            <p>
              {on
                ? 'Test režim je uključen. Računi koje sada zatvorite su probni i ne šalju se poreskoj upravi.'
                : mode.trainingSuspended
                  ? 'Test režim je pauziran: pravi fiskalni račun čeka slanje ili nije izdat. Novi računi se izdaju kao pravi.'
                  : closedForGood
                    ? 'Test režim više nije moguć: ovaj objekat je izdao pravi fiskalni račun.'
                    : 'Test režim je isključen. Svaki račun je pravi fiskalni račun.'}
            </p>
            {on && (
              <TouchButton variant="primary" disabled={busy} onClick={() => void change(false)}>
                Isključi test režim
              </TouchButton>
            )}
            {!on && !closedForGood && !confirming && (
              <TouchButton variant="secondary" disabled={busy} onClick={() => setConfirming(true)}>
                Uključi test režim
              </TouchButton>
            )}
            {!on && confirming && (
              <div
                role="alertdialog"
                aria-label="Potvrda uključivanja test režima"
                className="banner banner--warning"
              >
                <p>
                  Dok je test režim uključen, računi su probni i NE šalju se poreskoj upravi.
                  Uključite ga samo za obuku ili probu. Čim se izda prvi pravi fiskalni račun, test
                  režim se više ne može uključiti.
                </p>
                <TouchButton variant="primary" disabled={busy} onClick={() => void change(true)}>
                  {busy ? 'Uključivanje…' : 'Da, uključi test režim'}
                </TouchButton>{' '}
                <TouchButton
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                >
                  Odustani
                </TouchButton>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
