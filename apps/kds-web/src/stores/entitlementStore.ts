import { create } from "zustand";

export type ModuleId = "kds" | "pos" | "inventory" | "reports" | "settings";

export interface Entitlement {
  moduleId: ModuleId;
  enabled: boolean;
  features: string[];
}

interface EntitlementState {
  entitlements: Entitlement[];
  isLoaded: boolean;
  setEntitlements: (entitlements: Entitlement[]) => void;
  hasModule: (moduleId: ModuleId) => boolean;
  hasFeature: (moduleId: ModuleId, feature: string) => boolean;
}

export const useEntitlementStore = create<EntitlementState>()((set, get) => ({
  entitlements: [],
  isLoaded: false,

  setEntitlements: (entitlements: Entitlement[]) =>
    set({ entitlements, isLoaded: true }),

  hasModule: (moduleId: ModuleId) => {
    const entitlement = get().entitlements.find((e) => e.moduleId === moduleId);
    return entitlement?.enabled ?? false;
  },

  hasFeature: (moduleId: ModuleId, feature: string) => {
    const entitlement = get().entitlements.find((e) => e.moduleId === moduleId);
    return entitlement?.features.includes(feature) ?? false;
  },
}));
