import { Outlet, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './AuthProvider';
import { Header } from './Header';
import styles from './Layout.module.css';

export function Layout() {
  const { isAuthenticated } = useAuth();
  const location = useLocation();

  if (!isAuthenticated) {
    // The hash is kept: an address like /kuhinja/#kod=ABCD2345 carries the pairing code.
    return <Navigate to={{ pathname: '/login', hash: location.hash }} replace />;
  }

  return (
    <div className={styles.layout}>
      <Header />
      <main className={styles.main}>
        <Outlet />
      </main>
    </div>
  );
}
