/**
 * Marks a demo tenant (tenants.is_demo) (feature #9). `isDemo` is optional because
 * guest sessions stored before the field existed lack it — those show nothing.
 * Not dismissible by design.
 */
export function DemoChip({ isDemo }: { isDemo?: boolean }) {
  if (isDemo !== true) return null;
  return (
    <span className="demo-chip" role="status" aria-label="Demo restoran — podaci nisu stvarni">
      DEMO
    </span>
  );
}
