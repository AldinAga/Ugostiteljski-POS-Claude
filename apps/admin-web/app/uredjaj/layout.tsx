import type { Metadata } from 'next';
import BackToTop from '@/components/BackToTop';

export const metadata: Metadata = {
  title: 'Uređaj - Upravljanje lokalom',
};

// Deliberately no LoginBackground: it fetches its photo from the cloud, and this page has to
// render for a device whose internet is down.
export default function DeviceLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-gradient-to-b from-gray-100 to-gray-200 px-4 py-8 dark:from-gray-900 dark:to-gray-950">
      <div className="w-full max-w-md">{children}</div>
      <BackToTop />
    </div>
  );
}
