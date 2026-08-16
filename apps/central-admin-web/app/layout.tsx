import { Providers } from '@/components/Providers';
import { centralApiClient } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Initialize API client token from auth store (client-side)
  if (typeof window !== 'undefined') {
    const { token } = useAuthStore.getState();
    if (token) {
      centralApiClient.setToken(token);
    }
  }

  return (
    <html lang="hr" suppressHydrationWarning>
      <body className="min-h-screen bg-gray-50 dark:bg-gray-900">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}