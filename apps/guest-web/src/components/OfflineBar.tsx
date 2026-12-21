import { t, useLangStore } from '@/i18n';
import { useNetworkStore } from '@/stores/network';

/** Non-blocking connection notice. role=status (polite), not alert: browsing the menu still works. */
export function OfflineBar() {
  useLangStore((s) => s.lang);
  const online = useNetworkStore((s) => s.online);
  if (online) return null;
  return (
    <div className="banner banner--offline" role="status">
      {t('offline.banner')}
    </div>
  );
}
