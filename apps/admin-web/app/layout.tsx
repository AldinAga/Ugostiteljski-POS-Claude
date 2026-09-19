import type { Metadata } from 'next';
import './globals.css';
import Providers from './providers';
import ThemeScript from './theme-script';
import Footer from '@/components/Footer';

export const metadata: Metadata = {
  title: process.env.NEXT_PUBLIC_APP_NAME || 'Ugostiteljski POS - Admin',
  description: 'Administracija Ugostiteljskog POS sistema',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: ThemeScript mutates <html>'s class/style before
    // React hydrates, so the client tree legitimately differs from the server
    // tree on this element alone.
    <html lang="hr" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body>
        <Providers>{children}</Providers>
        <Footer />
      </body>
    </html>
  );
}
