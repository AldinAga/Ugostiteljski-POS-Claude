// globals.css carries the @tailwind directives and the theme variables. It was
// previously not imported anywhere, so none of it reached the browser.
import './globals.css';
import { Providers } from '@/components/Providers';
import ThemeScript from './theme-script';
import Footer from '@/components/Footer';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="hr" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body className="min-h-screen bg-gray-50 dark:bg-gray-900">
        <Providers>{children}</Providers>
        <Footer />
      </body>
    </html>
  );
}
