import { useEffect, useState } from 'react';
import { useApprovalRequest, type ApprovalState } from '@/hooks/useApprovalRequest';
import { isProbablyPrivateWindow } from '@/utils/privateWindow';
import loginStyles from '@/routes/Login.module.css';
import styles from './WaitingForApproval.module.css';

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
  /** A line the pairing store already holds (e.g. why this screen was sent back here). */
  notice?: string | null;
  /** Until codes are retired: the way to the code entry for a manager who has one. */
  onUseCode?: () => void;
}

/**
 * The kitchen screen while the owner decides. The number is the hero: the owner compares it with
 * the one in Upravljanje lokalom, often from across the kitchen, so it is set large and grouped.
 * Every change of state is announced through one polite live region. The till has the same
 * screen (apps/pos-web/src/features/pairing/WaitingForApproval.tsx).
 */
export function WaitingForApproval({ notice, onUseCode }: Props) {
  const approval = useApprovalRequest('kds');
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
    <div className={loginStyles.page}>
      <div className={`${loginStyles.card} ${styles.card}`}>
        <h1 className={loginStyles.title}>{HEADINGS[state]}</h1>

        {privateWindow && (
          <p className={styles.banner} role="note">
            {PRIVATE_WINDOW_MESSAGE}
          </p>
        )}
        {notice && state !== 'approved' && (
          <p className={styles.notice} role="alert">
            {notice}
          </p>
        )}

        <div className={styles.status} aria-live="polite" aria-atomic="true">
          {(state === 'starting' || (state === 'waiting' && !verificationCode)) && (
            <p className={styles.progress}>
              <span className={loginStyles.spinner} aria-hidden="true" />
              {message ?? 'Šaljem zahtev…'}
            </p>
          )}

          {state === 'waiting' && verificationCode && (
            <>
              <p className={styles.codeLabel} id="broj-za-proveru">
                Broj za proveru
              </p>
              <p className={styles.code} aria-labelledby="broj-za-proveru">
                {groupVerificationCode(verificationCode)}
              </p>
              <p className={styles.instruction}>
                Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom.
              </p>
              <p className={`${styles.progress} ${styles.quiet}`}>
                <span className={styles.pulse} aria-hidden="true" />
                {message ?? 'Čekam odluku…'}
              </p>
            </>
          )}

          {state === 'approved' && <p className={styles.instruction}>Povezivanje…</p>}

          {final && message && (
            <p className={loginStyles.error} role="alert">
              {message}
            </p>
          )}
        </div>

        {final && (
          <button type="button" className={loginStyles.submit} onClick={approval.retry}>
            Zatraži ponovo
          </button>
        )}

        {onUseCode && state !== 'approved' && (
          <p className={styles.hint}>
            <button type="button" className={styles.link} onClick={onUseCode}>
              Imam kod
            </button>
          </p>
        )}
      </div>
    </div>
  );
}
