/** Mirrors GET /mcp-keys (McpKeyService.list): never carries the key itself. */
export type McpKeyScope = 'read' | 'write';

export interface McpKey {
  id: string;
  name: string;
  /** First 8 characters after "mk_", enough to recognise a key, useless for using it. */
  keyPrefix: string;
  scope: McpKeyScope;
  employeeId: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateMcpKeyBody {
  name: string;
  scope: McpKeyScope;
  /** 1-365, the server defaults to 90. */
  expiresInDays?: number;
}

/** POST /mcp-keys: the only response that ever contains `key`. */
export interface CreatedMcpKey {
  id: string;
  key: string;
  keyPrefix: string;
  scope: McpKeyScope;
  expiresAt: string;
}
