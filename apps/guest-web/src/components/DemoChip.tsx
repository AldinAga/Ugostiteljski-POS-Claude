import { useT } from '@/i18n';

/**
 * Marks a demo tenant (tenants.is_demo) (feature #9). `isDemo` is optional because
 * guest sessions stored before the field existed lack it — those show nothing.
 * Not dismissible by design.
 */
export function DemoChip({ isDemo }: { isDemo?: boolean }) {
  const { t } = useT();
  if (isDemo !== true) return null;
  return (
    <span className="demo-chip" role="status" aria-label={t('demo.label')}>
      DEMO
    </span>
  );
}
