'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { AlertTriangle, Clock, Info, ShieldAlert, X } from 'lucide-react';
import { LICENCE_STATUS_ENABLED } from '@/lib/licenceStatusFlag';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { bannerFor, TONE_CLASS, type BannerLevel } from '@/lib/licence';

const ICON = {
  d14: Info,
  d7: AlertTriangle,
  d1: Clock,
  grace: AlertTriangle,
  expired: ShieldAlert,
};
const dismissKey = (level: BannerLevel) => `licence-banner-dismissed:${level}`;
const wasDismissed = (level: BannerLevel) => {
  try {
    return sessionStorage.getItem(dismissKey(level)) === '1';
  } catch {
    return false;
  }
};

/**
 * Strip in normal flow under the fixed header (never position:fixed, so it cannot cover the till).
 * Flag off or no data: renders nothing (no invented state).
 */
export default function LicenceBanner() {
  // The flag is a build-time constant, so the hook call below is never conditional at runtime.
  if (!LICENCE_STATUS_ENABLED) return null;
  return <LicenceBannerInner />;
}

function LicenceBannerInner() {
  const { data, isError, error } = useLicenceStatus();
  const pathname = usePathname();
  const [closed, setClosed] = useState<Set<BannerLevel>>(new Set());
  const banner = bannerFor(data, new Date());

  if (!banner) {
    // A failed check says nothing about the licence: show a quiet note, and only on /pretplata.
    const status = (error as { status?: number } | null)?.status;
    const unverifiable = isError && !data && (status === undefined || status >= 500);
    if (!unverifiable || pathname !== '/pretplata') return null;
    return (
      <div role="status" className={`flex items-center gap-2 px-4 py-2 text-sm ${TONE_CLASS.info}`}>
        <Info className="h-5 w-5 shrink-0" aria-hidden="true" />
        <span>Stanje licence nije proverljivo.</span>
      </div>
    );
  }
  if (banner.dismissible && (closed.has(banner.level) || wasDismissed(banner.level))) return null;

  const Icon = ICON[banner.level];
  const close = () => {
    try {
      sessionStorage.setItem(dismissKey(banner.level), '1');
    } catch {
      /* storage blocked: closing still works for this render */
    }
    setClosed(new Set(closed).add(banner.level));
  };
  return (
    <div
      role={banner.role}
      className={`flex items-start gap-2 px-4 py-2 text-sm font-medium ${TONE_CLASS[banner.tone]}`}
    >
      <Icon className="mt-2.5 h-5 w-5 shrink-0" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
        <span className="break-words py-2">{banner.text}</span>
        <Link
          href="/pretplata"
          className="inline-flex min-h-10 items-center underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
        >
          Pretplata i moduli
        </Link>
      </div>
      {banner.dismissible && (
        <button
          type="button"
          onClick={close}
          aria-label="Zatvori obaveštenje"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
