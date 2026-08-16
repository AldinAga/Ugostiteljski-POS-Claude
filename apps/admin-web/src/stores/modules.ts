import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  UnitOfMeasure,
  Warehouse,
  Supplier,
  InventoryProduct,
  InventoryLevel,
  InventoryMovement,
  PurchaseOrder,
  StockReceipt,
  StockCount,
} from '@/types';

interface InventoryState {
  // Units of Measure
  unitsOfMeasure: UnitOfMeasure[];
  setUnitsOfMeasure: (units: UnitOfMeasure[]) => void;
  addUnitOfMeasure: (unit: UnitOfMeasure) => void;
  updateUnitOfMeasure: (id: string, unit: Partial<UnitOfMeasure>) => void;
  removeUnitOfMeasure: (id: string) => void;

  // Warehouses
  warehouses: Warehouse[];
  setWarehouses: (warehouses: Warehouse[]) => void;
  addWarehouse: (warehouse: Warehouse) => void;
  updateWarehouse: (id: string, warehouse: Partial<Warehouse>) => void;
  removeWarehouse: (id: string) => void;

  // Suppliers
  suppliers: Supplier[];
  setSuppliers: (suppliers: Supplier[]) => void;
  addSupplier: (supplier: Supplier) => void;
  updateSupplier: (id: string, supplier: Partial<Supplier>) => void;
  removeSupplier: (id: string) => void;

  // Inventory Products
  products: InventoryProduct[];
  setProducts: (products: InventoryProduct[]) => void;
  addProduct: (product: InventoryProduct) => void;
  updateProduct: (id: string, product: Partial<InventoryProduct>) => void;
  removeProduct: (id: string) => void;
  selectedProduct: InventoryProduct | null;
  setSelectedProduct: (product: InventoryProduct | null) => void;

  // Inventory Levels
  levels: InventoryLevel[];
  setLevels: (levels: InventoryLevel[]) => void;

  // Inventory Movements
  movements: InventoryMovement[];
  setMovements: (movements: InventoryMovement[]) => void;

  // Purchase Orders
  purchaseOrders: PurchaseOrder[];
  setPurchaseOrders: (orders: PurchaseOrder[]) => void;
  addPurchaseOrder: (order: PurchaseOrder) => void;
  updatePurchaseOrder: (id: string, order: Partial<PurchaseOrder>) => void;
  removePurchaseOrder: (id: string) => void;
  selectedPurchaseOrder: PurchaseOrder | null;
  setSelectedPurchaseOrder: (order: PurchaseOrder | null) => void;

  // Stock Receipts
  stockReceipts: StockReceipt[];
  setStockReceipts: (receipts: StockReceipt[]) => void;
  addStockReceipt: (receipt: StockReceipt) => void;
  updateStockReceipt: (id: string, receipt: Partial<StockReceipt>) => void;
  removeStockReceipt: (id: string) => void;

  // Stock Counts
  stockCounts: StockCount[];
  setStockCounts: (counts: StockCount[]) => void;
  addStockCount: (count: StockCount) => void;
  updateStockCount: (id: string, count: Partial<StockCount>) => void;
  removeStockCount: (id: string) => void;
  selectedStockCount: StockCount | null;
  setSelectedStockCount: (count: StockCount | null) => void;

  // Reorder Report
  reorderReport: any[]; // We'll define the type later or use any for simplicity
  setReorderReport: (report: any[]) => void;
}

export const useInventoryStore = create<InventoryState>()(
  persist(
    (set, get) => ({
      // Units of Measure
      unitsOfMeasure: [],
      setUnitsOfMeasure: (units) => set({ unitsOfMeasure: units }),
      addUnitOfMeasure: (unit) => set((state) => ({ unitsOfMeasure: [...state.unitsOfMeasure, unit] })),
      updateUnitOfMeasure: (id, unit) =>
        set((state) => ({
          unitsOfMeasure: state.unitsOfMeasure.map((u) => (u.id === id ? { ...u, ...unit } : u)),
        })),
      removeUnitOfMeasure: (id) =>
        set((state) => ({ unitsOfMeasure: state.unitsOfMeasure.filter((u) => u.id !== id) })),

      // Warehouses
      warehouses: [],
      setWarehouses: (warehouses) => set({ warehouses: warehouses }),
      addWarehouse: (warehouse) => set((state) => ({ warehouses: [...state.warehouses, warehouse] })),
      updateWarehouse: (id, warehouse) =>
        set((state) => ({
          warehouses: state.warehouses.map((w) => (w.id === id ? { ...w, ...warehouse } : w)),
        })),
      removeWarehouse: (id) =>
        set((state) => ({ warehouses: state.warehouses.filter((w) => w.id !== id) })),

      // Suppliers
      suppliers: [],
      setSuppliers: (suppliers) => set({ suppliers: suppliers }),
      addSupplier: (supplier) => set((state) => ({ suppliers: [...state.suppliers, supplier] })),
      updateSupplier: (id, supplier) =>
        set((state) => ({
          suppliers: state.suppliers.map((s) => (s.id === id ? { ...s, ...supplier } : s)),
        })),
      removeSupplier: (id) =>
        set((state) => ({ suppliers: state.suppliers.filter((s) => s.id !== id) })),

      // Inventory Products
      products: [],
      setProducts: (products) => set({ products: products }),
      addProduct: (product) => set((state) => ({ products: [...state.products, product] })),
      updateProduct: (id, product) =>
        set((state) => ({
          products: state.products.map((p) => (p.id === id ? { ...p, ...product } : p)),
        })),
      removeProduct: (id) =>
        set((state) => ({ products: state.products.filter((p) => p.id !== id) })),
      selectedProduct: null,
      setSelectedProduct: (product) => set({ selectedProduct: product }),

      // Inventory Levels
      levels: [],
      setLevels: (levels) => set({ levels: levels }),

      // Inventory Movements
      movements: [],
      setMovements: (movements) => set({ movements: movements }),

      // Purchase Orders
      purchaseOrders: [],
      setPurchaseOrders: (orders) => set({ purchaseOrders: orders }),
      addPurchaseOrder: (order) => set((state) => ({ purchaseOrders: [...state.purchaseOrders, order] })),
      updatePurchaseOrder: (id, order) =>
        set((state) => ({
          purchaseOrders: state.purchaseOrders.map((o) => (o.id === id ? { ...o, ...order } : o)),
        })),
      removePurchaseOrder: (id) =>
        set((state) => ({ purchaseOrders: state.purchaseOrders.filter((o) => o.id !== id) })),
      selectedPurchaseOrder: null,
      setSelectedPurchaseOrder: (order) => set({ selectedPurchaseOrder: order }),

      // Stock Receipts
      stockReceipts: [],
      setStockReceipts: (receipts) => set({ stockReceipts: receipts }),
      addStockReceipt: (receipt) => set((state) => ({ stockReceipts: [...state.stockReceipts, receipt] })),
      updateStockReceipt: (id, receipt) =>
        set((state) => ({
          stockReceipts: state.stockReceipts.map((r) => (r.id === id ? { ...r, ...receipt } : r)),
        })),
      removeStockReceipt: (id) =>
        set((state) => ({ stockReceipts: state.stockReceipts.filter((r) => r.id !== id) })),

      // Stock Counts
      stockCounts: [],
      setStockCounts: (counts) => set({ stockCounts: counts }),
      addStockCount: (count) => set((state) => ({ stockCounts: [...state.stockCounts, count] })),
      updateStockCount: (id, count) =>
        set((state) => ({
          stockCounts: state.stockCounts.map((c) => (c.id === id ? { ...c, ...count } : c)),
        })),
      removeStockCount: (id) =>
        set((state) => ({ stockCounts: state.stockCounts.filter((c) => c.id !== id) })),
      selectedStockCount: null,
      setSelectedStockCount: (count) => set({ selectedStockCount: count }),

      // Reorder Report
      reorderReport: [],
      setReorderReport: (report) => set({ reorderReport: report }),
    }),
    {
      name: 'inventory-storage', // name of the item in the storage (must be unique)
      getStorage: () => localStorage, // (optional) by default, 'localStorage' is used
    }
  )
);