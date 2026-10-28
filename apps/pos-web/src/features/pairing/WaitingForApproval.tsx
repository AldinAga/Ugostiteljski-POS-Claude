import { useEffect, useState } from 'react';
import { Logo, TouchButton } from '@/components';
import { isProbablyPrivateWindow } from '@/utils/privateWindow';
import { useApprovalRequest, type ApprovalState } from './useApprovalRequest';

/** "482173" -> "48 21 73": read aloud and compared in pairs, like a phone number. */
export function groupVerificationCode(code: string): string {
  return code.replace(/(\d{2})(?=\d)/g, '$1 ');
}

const HEADINGS: Record<ApprovalState, string> = {
  starting: 'Čeka odobrenje',
  waiting: 'Čeka odobrenje',
  approved: 'Uređaj je odobren',
  rejected: 'Odobrenje uređaja',
  expired: 'Odobrenje uređaja',
  error: 'Odobrenje uređaja',
};

export const PRIVATE_WINDOW_MESSAGE =
  'Ovaj prozor je privatan i zaboraviće uparivanje. Otvorite običan prozor.';

interface Props {
  /** A line the pairing store already holds (e.g. why this till was sent back here). */
  notice?: string | null;
  /** Until codes are retired: the way to the code entry for a manager who has one. */
  onUseCode?: () => void;
}

/**
 * The till's screen while the owner decides. The number is the hero: the owner compares it with
 * the one in Upravljanje lokalom, often from across the counter, so it is set large and grouped.
 * Every change of state is announced through one polite live region.
 */
export function WaitingForApproval({ notice, onUseCode }: Props) {
  const approval = useApprovalRequest('pos');
  const [privateWindow, setPrivateWindow] = useState(false);

  useEffect(() => {
    let active = true;
    void isProbablyPrivateWindow().then((value) => {
      if (active) setPrivateWindow(value);
    });
    return () => {
      active = false;
    };
  }, []);

  const { state, verificationCode, message } = approval;
  const final = state === 'rejected' || state === 'expired' || state === 'error';

  return (
    <div className="login-page">
      <div className="login-card login-card--approval">
        <Logo className="login-logo" wordmark={false} />
        <h1 className="gradient-heading">{HEADINGS[state]}</h1>

        {privateWindow && (
          <p className="approval-banner" role="note">
            {PRIVATE_WINDOW_MESSAGE}
          </p>
        )}
        {notice && state !== 'approved' && (
          <p className="approval-notice" role="alert">
            {notice}
          </p>
        )}

        <div className="approval-status" aria-live="polite" aria-atomic="true">
          {(state === 'starting' || (state === 'waiting' && !verificationCode)) && (
            <p className="approval-progress">
              <span className="btn-spinner" aria-hidden="true" />
              {message ?? 'Šaljem zahtev…'}
            </p>
          )}

          {state === 'waiting' && verificationCode && (
            <>
              <p className="approval-code-label" id="broj-za-proveru">
                Broj za proveru
              </p>
              <p className="approval-code" aria-labelledby="broj-za-proveru">
                {groupVerificationCode(verificationCode)}
              </p>
              <p className="approval-instruction">
                Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom.
              </p>
              <p className="approval-progress approval-progress--quiet">
                <span className="approval-pulse" aria-hidden="true" />
                {message ?? 'Čekam odluku…'}
              </p>
            </>
          )}

          {state === 'approved' && <p className="approval-instruction">Povezivanje…</p>}

          {final && message && (
            <p className="form-error approval-final" role="alert">
              {message}
            </p>
          )}
        </div>

        {final && (
          <TouchButton
            variant="primary"
            size="xl"
            fullWidth
            onClick={approval.retry}
            className="login-submit"
          >
            Zatraži ponovo
          </TouchButton>
        )}

        {onUseCode && state !== 'approved' && (
          <p className="pairing-hint">
            <button type="button" className="approval-link" onClick={onUseCode}>
              Imam kod
            </button>
          </p>
        )}
      </div>
    </div>
  );
}
