import { BadRequestException, ForbiddenException } from '@nestjs/common';

/**
 * What JwtAuthGuard leaves on the request. `guestTableId` is set only for a
 * QR-guest session token (GuestService.redeemTableToken) and is undefined for
 * every staff token.
 */
export type AuthenticatedRequest = {
  tenantId?: string;
  employeeId?: string;
  guestTableId?: string;
};

/**
 * The only way guest routes read the table: from the token claim, never from
 * the body or query. A staff token (no claim) is refused.
 */
export function requireGuestTable(request: AuthenticatedRequest): {
  tenantId: string;
  tableId: string;
} {
  if (!request?.tenantId || !request.guestTableId) {
    throw new ForbiddenException('Zahtev može poslati samo gost za stolom.');
  }
  return { tenantId: request.tenantId, tableId: request.guestTableId };
}

/**
 * The QR guest is a real employee of the tenant ("QR-GUEST"), so its token
 * passes every tenant guard; the guestTableId claim is what tells it apart.
 * Staff-only routes call this so a guest cannot list or acknowledge every
 * table's requests. GuestTokenGuard now refuses guest tokens globally on any
 * route without @GuestAllowed(); this check stays as defence in depth on the
 * staff routes in case one is ever marked by mistake.
 */
export function requireStaffPrincipal(request: AuthenticatedRequest): {
  tenantId: string;
  employeeId: string;
} {
  if (request?.guestTableId) {
    throw new ForbiddenException('Gost nema pristup zahtevima osoblja.');
  }
  if (!request?.tenantId || !request.employeeId) {
    throw new BadRequestException('Nedostaje tenant u zahtevu.');
  }
  return { tenantId: request.tenantId, employeeId: request.employeeId };
}
