import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "./AuthProvider";
import { useKDSStore } from "@/stores/kdsStore";
import styles from "./Header.module.css";

export function Header() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const stationName = useKDSStore((s) => s.stationName);
  const isConnected = useKDSStore((s) => s.isConnected);

  const handleLogout = async (): Promise<void> => {
    await logout();
    navigate("/login");
  };

  return (
    <header className={styles.header}>
      <div className={styles.left}>
        <Link to="/dashboard" className={styles.logo}>
          KDS
        </Link>
        <span className={styles.stationName}>
          {stationName ? stationName : "Kitchen Display"}
        </span>
      </div>

      <div className={styles.center}>
        <span
          className={`${styles.conn} ${
            isConnected ? styles.connOn : styles.connOff
          }`}
        >
          {isConnected ? "Uživo" : "Oflajn"}
        </span>
      </div>

      <div className={styles.right}>
        <Link to="/settings" className={styles.settingsLink}>
          Postavke
        </Link>
        <button onClick={handleLogout} className={styles.logoutButton}>
          Odjava
        </button>
      </div>
    </header>
  );
}
