import { Outlet, Navigate } from "react-router-dom";
import { useAuth } from "./AuthProvider";
import { Header } from "./Header";
import styles from "./Layout.module.css";

export function Layout() {
  const { isAuthenticated } = useAuth();

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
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
