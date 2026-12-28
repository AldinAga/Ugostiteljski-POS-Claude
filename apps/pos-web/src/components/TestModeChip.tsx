import { useReceiptModeStore } from '@/stores/receiptMode';

/** "TEST REŽIM" next to the screen title while the location's test mode is on. Reads the shared store only. */
export function TestModeChip() {
  const on = useReceiptModeStore((s) => s.trainingMode);
  if (!on) return null;
  return (
    <span className="demo-chip" role="status" data-testid="test-mode-chip">
      TEST REŽIM
    </span>
  );
}
