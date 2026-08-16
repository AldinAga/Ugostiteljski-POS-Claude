import { create } from 'zustand'

export interface Module {
  id: string
  name: string
  enabled: boolean
  requiredPermission?: string
}

interface ModulesState {
  modules: Module[]
  loadModules: () => Promise<void>
  isModuleEnabled: (moduleId: string) => boolean
}

const DEFAULT_MODULES: Module[] = [
  { id: 'orders', name: 'Narudžbe', enabled: true },
  { id: 'tables', name: 'Stolovi', enabled: true },
  { id: 'menu', name: 'Jelovnik', enabled: true },
  { id: 'payments', name: 'Plaćanja', enabled: true },
  { id: 'reports', name: 'Izvještaji', enabled: false, requiredPermission: 'reports:read' },
  { id: 'inventory', name: 'Skladište', enabled: false, requiredPermission: 'inventory:read' },
  { id: 'customers', name: 'Kupci', enabled: false, requiredPermission: 'customers:read' },
  { id: 'reservations', name: 'Rezervacije', enabled: false, requiredPermission: 'reservations:read' },
]

export const useModulesStore = create<ModulesState>((set, get) => ({
  modules: DEFAULT_MODULES,

  loadModules: async () => {
    // TODO: Load modules from API based on subscription
    set({ modules: DEFAULT_MODULES })
  },

  isModuleEnabled: (moduleId: string) => {
    const module = get().modules.find((m) => m.id === moduleId)
    return module?.enabled ?? false
  },
}))
