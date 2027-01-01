import { useRef } from 'react';
import { Outlet, Navigate } from 'react-router-dom';
import { useAuth } from './AuthProvider';
import { BackToTop } from './BackToTop';
import { Header } from './Header';
import styles from './Layout.module.css';

export function Layout() {
  const { isAuthenticated } = useAuth();
  const mainRef = useRef<HTMLElement>(null);

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return (
    <div className={styles.layout}>
      <Header />
      <main className={styles.main} ref={mainRef}>
        <Outlet />
      </main>
      {/* Settings and the station list scroll here on a small tablet. Station and Expo scroll in
          their own board, which has its own button; this one stays hidden while main is at the top. */}
      <BackToTop target={mainRef} />
    </div>
  );
}
