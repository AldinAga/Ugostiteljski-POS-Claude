import type { PurchaseOrder, Warehouse } from '@/types';

export interface ReceiveSubmit {
  warehouseId: string;
  receivedByLine: Record<string, number>;
}

export interface ReceiveDialogProps {
  order: PurchaseOrder;
  warehouses: Warehouse[];
  pending: boolean;
  /** Error from the last attempt, rendered inside the dialog so it stays next to the form. */
  error?: string | null;
  onClose: () => void;
  onSubmit: (data: ReceiveSubmit) => void;
}
