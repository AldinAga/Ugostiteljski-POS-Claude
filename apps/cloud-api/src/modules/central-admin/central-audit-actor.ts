import type { AuditLogInput } from '../audit/audit.service';

/**
 * Actor fields for an audit entry written by a central-admin route.
 *
 * The `actor_type` enum has no central-admin value, and widening a Postgres enum
 * for two call sites is not worth a migration: a central admin is a platform
 * user, so the entry is `actorType: 'user'` with the central admin's id, and
 * `metadata.principal` says which identity space that id belongs to, so it is
 * never confused with a tenant user id. The id comes from CentralAuthGuard
 * (`request.centralAdminId`), never from the client.
 */
export function centralAuditActor(request: {
  centralAdminId?: string;
}): Pick<AuditLogInput, 'actorType' | 'actorId' | 'metadata'> {
  return {
    actorType: 'user',
    actorId: request?.centralAdminId,
    metadata: { principal: 'central_admin' },
  };
}
