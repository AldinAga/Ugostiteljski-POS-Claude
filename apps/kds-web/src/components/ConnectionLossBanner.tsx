import styles from '@/routes/Station.module.css';

/** Always mounted so the text is announced when it appears. Shared by Station and Expo. */
export function ConnectionLossBanner({ lost }: { lost: boolean }) {
  return (
    <div role="alert" className={lost ? styles.errorText : undefined}>
      {lost ? 'Veza sa serverom je prekinuta. Provjerite mrežu.' : ''}
      {lost && (
        <button type="button" onClick={() => window.location.reload()}>
          Pokušaj ponovo
        </button>
      )}
    </div>
  );
}
