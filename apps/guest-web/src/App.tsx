import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { ConfirmationPage, LandingPage, MenuPage, RedeemPage } from '@/routes';
import { useApplyBranding } from '@/hooks/useApplyBranding';
import { Footer } from '@/components/Footer';
import { BackToTop } from '@/components/BackToTop';

export function App() {
  // Applies the active session's tenant accent colour as CSS custom-property overrides --
  // called once here (not per-route) so it reacts to session changes anywhere in the app.
  useApplyBranding();

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/t/:token" element={<RedeemPage />} />
        <Route path="/meni" element={<MenuPage />} />
        <Route path="/poslato" element={<ConfirmationPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <Footer />
      <BackToTop />
    </BrowserRouter>
  );
}
