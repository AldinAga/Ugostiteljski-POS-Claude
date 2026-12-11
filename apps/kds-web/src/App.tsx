import { Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './components/AuthProvider';
import { Layout } from './components/Layout';
import { Footer } from './components/Footer';
import { MigrationBanner } from './components/MigrationBanner';
import { Dashboard } from './routes/Dashboard';
import { Station } from './routes/Station';
import { Expo } from './routes/Expo';
import { Settings } from './routes/Settings';
import { Login } from './routes/Login';
import { NotFound } from './routes/NotFound';
import { useSettingsStore } from './stores/settingsStore';
import { useEffect } from 'react';

export function App() {
  const largeFonts = useSettingsStore((s) => s.largeFonts);
  const highContrast = useSettingsStore((s) => s.highContrast);

  // Primijeni izgled (fontovi/kontrast) na cijeli dokument.
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('kds-large-fonts', largeFonts);
    root.classList.toggle('kds-high-contrast', highContrast);
  }, [largeFonts, highContrast]);

  return (
    <AuthProvider>
      <Footer />
      <MigrationBanner />
      <Routes>
        {/* Public routes */}
        <Route path="/login" element={<Login />} />
        {/* The gateway start page links new screens here (/kuhinja/pairing); Login picks the
            gateway's approval screen or the cloud build's email form, as on /login. */}
        <Route path="/pairing" element={<Login />} />

        {/* Protected routes */}
        <Route path="/" element={<Layout />}>
          <Route index element={<Navigate to="/dashboard" replace />} />
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="station/:stationId" element={<Station />} />
          <Route path="expo" element={<Expo />} />
          <Route path="settings" element={<Settings />} />
        </Route>

        {/* Fallback */}
        <Route path="*" element={<NotFound />} />
      </Routes>
    </AuthProvider>
  );
}
