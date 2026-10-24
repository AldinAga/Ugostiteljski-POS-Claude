'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useOnboardingProgress } from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';

const REDIRECTED_KEY = 'firstRun.redirected';

/**
 * Dashboard entry point to "Prvo pokretanje". GET /onboarding/progress is behind settings.manage,
 * so without it the query is never enabled: an employee gets no card and no 403, not a hidden card.
 * A fresh owner is sent to the wizard once per browser session; after that the card is the way
 * back, so leaving the wizard does not trap them in a redirect on every dashboard visit.
 */
export default function FirstRunCard() {
  const router = useRouter();
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);
  const { data } = useOnboardingProgress({ enabled: canManage });
  const incomplete = canManage && data?.complete === false;

  useEffect(() => {
    if (!incomplete) return;
    try {
      if (window.sessionStorage.getItem(REDIRECTED_KEY)) return;
      window.sessionStorage.setItem(REDIRECTED_KEY, '1');
    } catch {
      // Storage blocked: no memory of a redirect, so do not redirect at all.
      return;
    }
    router.replace('/prvo-pokretanje');
  }, [incomplete, router]);

  if (!incomplete) return null;

  return (
    <div className="admin-card mb-6 flex flex-wrap items-center justify-between gap-4 p-5">
      <div>
        <h2 className="text-base font-semibold text-gray-900 dark:text-white">
          Završite prvo pokretanje
        </h2>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
          Još nekoliko koraka do prve porudžbine.
        </p>
      </div>
      <Link href="/prvo-pokretanje" className="btn-primary">
        Nastavi
      </Link>
    </div>
  );
}
