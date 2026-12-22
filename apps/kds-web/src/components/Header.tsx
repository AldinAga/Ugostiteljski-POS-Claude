import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from './AuthProvider';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { clearBoardCaches } from '@/utils/clearBoardCaches';
import { clearDeviceCredential } from '@/utils/deviceCredential';
import { appPath, servedByGateway } from '@/utils/gatewayMode';
import { useRestaurantBrand } from '@/hooks/useRestaurantBrand';
import { DemoChip } from './DemoChip';
import { ManagerPinDialog } from './ManagerPinDialog';
import styles from './Header.module.css';

/** The two actions a manager's PIN guards on a kitchen screen behind the gateway. */
type GuardedAction = 'change-station' | 'unlink';

export function Header() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const stationName = useKDSStore((s) => s.stationName);
  const isConnected = useKDSStore((s) => s.isConnected);
  const gateway = servedByGateway();
  const brand = useRestaurantBrand();
  const [pending, setPending] = useState<GuardedAction | null>(null);

  const handleLogout = async (): Promise<void> => {
    await logout();
    navigate('/login');
  };

  const runGuarded = (action: GuardedAction): void => {
    setPending(null);
    if (action === 'change-station') {
      // Back to the list; the choice made there replaces this one.
      useSettingsStore.getState().set({ kitchenStationId: null });
      useKDSStore.getState().clearStation();
      navigate('/dashboard');
      return;
    }
    // Unlink: this screen forgets who it is. A full navigation, so nothing built on the old
    // credential (the board, the socket) survives.
    clearDeviceCredential();
    clearBoardCaches();
    useSettingsStore.getState().set({ kitchenStationId: null, locationId: '' });
    window.location.assign(appPath('/login'));
  };

  return (
    <>
      <header className={styles.header}>
        <div className={styles.left}>
          <Link
            to="/dashboard"
            className={styles.logo}
            aria-label={brand ? `${brand.name}, početna` : undefined}
          >
            {brand?.logoSrc ? (
              <img src={brand.logoSrc} alt="" className={styles.brandLogo} />
            ) : (
              'KDS'
            )}
          </Link>
          {brand && <span className={styles.restaurantName}>{brand.name}</span>}
          <span className={styles.stationName}>
            {stationName ? stationName : 'Kuhinjski ekran'}
          </span>
          <DemoChip />
        </div>

        <div className={styles.center}>
          <span className={`${styles.conn} ${isConnected ? styles.connOn : styles.connOff}`}>
            {isConnected ? 'Uživo' : 'Oflajn'}
          </span>
        </div>

        <div className={styles.right}>
          <Link to="/settings" className={styles.settingsLink}>
            Postavke
          </Link>
          {gateway ? (
            <>
              <button onClick={() => setPending('change-station')} className={styles.logoutButton}>
                Promeni stanicu
              </button>
              <button onClick={() => setPending('unlink')} className={styles.logoutButton}>
                Odveži ekran
              </button>
            </>
          ) : (
            <button onClick={handleLogout} className={styles.logoutButton}>
              Odjava
            </button>
          )}
        </div>
      </header>

      {pending && (
        <ManagerPinDialog
          title={pending === 'change-station' ? 'Promeni stanicu' : 'Odveži ekran'}
          onAllowed={() => runGuarded(pending)}
          onCancel={() => setPending(null)}
        />
      )}
    </>
  );
}
