import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { ModuleAuditResponse, TenantModulesResponse } from '@/types/modules';

export const MODULES_KEY = ['modules'] as const;

/** GET /modules — effective state of every module for this tenant. */
export function useModules() {
  return useQuery({
    queryKey: MODULES_KEY,
    queryFn: () => apiClient.get<TenantModulesResponse>('/modules'),
  });
}

/** GET /modules/:moduleKey/audit — enabled only while the history panel is open. */
export function useModuleAudit(moduleKey: string, limit: number, offset: number, enabled: boolean) {
  return useQuery({
    queryKey: [...MODULES_KEY, moduleKey, 'audit', limit, offset],
    queryFn: () =>
      apiClient.get<ModuleAuditResponse>(
        `/modules/${encodeURIComponent(moduleKey)}/audit?limit=${limit}&offset=${offset}`
      ),
    enabled,
  });
}

/** Refreshes the module list and every open history after a PATCH. */
export function useInvalidateModules() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: MODULES_KEY });
}
