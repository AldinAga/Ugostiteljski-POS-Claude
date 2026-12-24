import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { CreateMcpKeyBody, CreatedMcpKey, McpKey } from '@/types/mcpKeys';

export const MCP_KEYS_KEY = ['mcp-keys'] as const;

/** GET /mcp-keys: owner only server-side (403 for anyone else). The list never carries a key. */
export function useMcpKeys(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: MCP_KEYS_KEY,
    queryFn: () => apiClient.get<McpKey[]>('/mcp-keys'),
    enabled: options?.enabled ?? true,
    // A 403 will not turn into a 200 by retrying.
    retry: false,
  });
}

/**
 * POST /mcp-keys. The response holds the full key once. The caller copies it into its own state and
 * calls `reset()`, so the query cache does not keep the secret; only the list is refetched.
 */
export function useCreateMcpKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateMcpKeyBody) => apiClient.post<CreatedMcpKey>('/mcp-keys', body),
    // The result holds the full key. Without this the MutationCache keeps it for 5 minutes after
    // reset(); with 0 the mutation is dropped as soon as nothing observes it.
    gcTime: 0,
    onSuccess: () => qc.invalidateQueries({ queryKey: MCP_KEYS_KEY }),
  });
}

/** DELETE /mcp-keys/:id (204). The server keeps the row and stamps `revokedAt`. */
export function useRevokeMcpKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/mcp-keys/${encodeURIComponent(id)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: MCP_KEYS_KEY }),
  });
}
