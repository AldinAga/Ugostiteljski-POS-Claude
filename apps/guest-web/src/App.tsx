import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { ConfirmationPage, LandingPage, MenuPage, RedeemPage } from '@/routes';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/t/:token" element={<RedeemPage />} />
        <Route path="/meni" element={<MenuPage />} />
        <Route path="/poslato" element={<ConfirmationPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
