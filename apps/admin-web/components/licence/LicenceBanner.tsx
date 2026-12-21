'use client';

import Link from 'next/link';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { LICENCE_STATUS_ENABLED } from '@/lib/licenceStatusFlag';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { bannerFor } from '@/lib/licence';

/** Header strip under the fixed header. Flag off or no data: renders nothing (no invented state). */
export default function LicenceBanner() {
  // The flag is a build-time constant, so the hook call below is never conditional at runtime.
  if (!LICENCE_STATUS_ENABLED) return null;
  return <LicenceBannerInner />;
}

function LicenceBannerInner() {
  const { data } = useLicenceStatus();
  const banner = bannerFor(data, new Date());
  if (!banner) return null;
  const danger = banner.tone === 'danger';
  const Icon = danger ? ShieldAlert : AlertTriangle;
  return (
    <div
      role={banner.role}
      className={`flex flex-wrap items-center gap-2 px-4 py-2 text-sm font-medium ${
        danger
          ? 'bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100'
          : 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100'
      }`}
    >
      <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
      <span>{banner.text}.</span>
      <Link
        href="/pretplata"
        className="inline-flex min-h-10 items-center underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
      >
        Pretplata i moduli
      </Link>
    </div>
  );
}
