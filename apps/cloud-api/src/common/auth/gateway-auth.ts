import { UnauthorizedException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as schema from '../../database/schema';

/** Who is on the other end of a gateway-authenticated request; set on `request.gateway`. */
export interface AuthenticatedGateway {
  id: string;
  tenantId: string;
  locationId: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Authenticates a site gateway by its own device credential. The one implementation behind both
 * GatewayDeviceAuthGuard (routes a gateway calls for itself) and GatewayTerminalGuard (every
 * request a terminal makes through its gateway), so the two can never disagree about what a
 * valid gateway is.
 *
 * Every failure is the same 401: unknown id, malformed id, wrong credential, a row that is not
 * an active site gateway, or one with no credential hash. The tenant and location come from the
 * stored row; the caller supplies neither. A client-held id proves nothing until the credential
 * matches, and nothing here reveals which of those checks failed.
 */
export async function authenticateGateway(
  db: any,
  id: string | undefined,
  credential: string | undefined
): Promise<AuthenticatedGateway> {
  const refuse = () => new UnauthorizedException('Invalid device credential');
  if (
    typeof id !== 'string' ||
    !UUID_RE.test(id) ||
    typeof credential !== 'string' ||
    !credential
  ) {
    throw refuse();
  }
  const [device] = await db.select().from(schema.devices).where(eq(schema.devices.id, id)).limit(1);
  if (
    !device ||
    device.status !== 'active' ||
    device.deviceType !== 'site_gateway' ||
    !device.credentialHash
  ) {
    throw refuse();
  }
  const expected = Buffer.from(device.credentialHash, 'hex');
  const provided = Buffer.from(sha256Hex(credential), 'hex');
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    throw refuse();
  }
  return { id: device.id, tenantId: device.tenantId, locationId: device.locationId };
}
