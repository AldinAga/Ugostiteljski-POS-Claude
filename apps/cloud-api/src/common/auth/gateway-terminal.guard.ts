import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { and, eq, inArray } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { authenticateGateway } from './gateway-auth';

/**
 * Who a till or kitchen screen is, as the cloud sees it: an active child of an active gateway.
 * Every field comes from stored rows; nothing in it is a value the client supplied.
 */
export interface GatewayTerminalPrincipal {
  gatewayId: string;
  terminalId: string;
  terminalType: 'pos' | 'kds';
  tenantId: string;
  locationId: string;
  kitchenStationId: string | null;
}

export const TERMINAL_ID_HEADER = 'x-terminal-id';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Failed terminal checks one address may make per window before it is answered 429. */
export const TERMINAL_AUTH_FAILURE_LIMIT = 20;
export const TERMINAL_AUTH_FAILURE_WINDOW_MS = 60_000;

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

interface FailureWindow {
  count: number;
  resetAt: number;
}

/**
 * Authenticates a request that a gateway makes on behalf of one of its terminals (till or kitchen
 * screen): X-Device-ID / X-Device-Credential are the GATEWAY's, X-Terminal-Id names the terminal.
 * The request is authenticated as both: the gateway by its credential, the terminal by being an
 * active child of that very gateway in that gateway's tenant. On success `request.gatewayTerminal`
 * is set; for a kitchen screen (which has no employee session) `request.tenantId` is set too, so
 * the guards after this one see a tenant. A pos terminal's tenant is NOT set here: it comes from
 * the employee's token, and JwtAuthGuard refuses a token of any other tenant.
 *
 * A request without X-Terminal-Id is not touched at all.
 *
 * Every failure once a terminal id is presented is the same 401, whichever check failed. This
 * guard runs BEFORE the throttler (the throttler's key needs the terminal it establishes), so
 * failures are counted per address here, in process memory, and an address past the limit is
 * answered 429 before any database work. Without that, this guard would be an unthrottled
 * credential-guessing and database-lookup path.
 */
@Injectable()
export class GatewayTerminalGuard implements CanActivate {
  private readonly failures = new Map<string, FailureWindow>();

  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest();
    const headers = request.headers ?? {};
    const rawTerminalId = headers[TERMINAL_ID_HEADER];
    if (rawTerminalId === undefined) return true;

    const key = String(request.ip ?? 'unknown');
    const now = Date.now();
    const window = this.failures.get(key);
    if (window && window.resetAt > now && window.count >= TERMINAL_AUTH_FAILURE_LIMIT) {
      const response = context.switchToHttp().getResponse();
      response?.header?.('Retry-After', String(Math.ceil((window.resetAt - now) / 1000)));
      throw new ThrottlerException();
    }

    try {
      request.gatewayTerminal = await this.authenticate(
        headerValue(headers['x-device-id']),
        headerValue(headers['x-device-credential']),
        headerValue(rawTerminalId)
      );
    } catch (err) {
      this.recordFailure(key, now);
      // Whatever went wrong (including a database error) must not be told apart by the caller.
      if (err instanceof UnauthorizedException) throw err;
      throw new UnauthorizedException('Invalid device credential');
    }

    const principal: GatewayTerminalPrincipal = request.gatewayTerminal;
    if (principal.terminalType === 'kds') request.tenantId = principal.tenantId;
    return true;
  }

  private async authenticate(
    gatewayId: string | undefined,
    credential: string | undefined,
    terminalId: string | undefined
  ): Promise<GatewayTerminalPrincipal> {
    const refuse = () => new UnauthorizedException('Invalid device credential');
    if (!terminalId || !UUID_RE.test(terminalId)) throw refuse();

    const gateway = await authenticateGateway(this.db, gatewayId, credential);

    // The terminal id is a claim by the caller. It counts only as an ACTIVE child of THIS
    // gateway in THIS gateway's tenant. The foreign keys are plain, so the tenant is checked
    // here, in the predicate, and never inferred from the parent link alone.
    const [terminal] = await this.db
      .select({
        id: schema.devices.id,
        deviceType: schema.devices.deviceType,
        tenantId: schema.devices.tenantId,
        locationId: schema.devices.locationId,
        kitchenStationId: schema.devices.kitchenStationId,
      })
      .from(schema.devices)
      .where(
        and(
          eq(schema.devices.id, terminalId),
          eq(schema.devices.parentDeviceId, gateway.id),
          eq(schema.devices.tenantId, gateway.tenantId),
          eq(schema.devices.status, 'active'),
          inArray(schema.devices.deviceType, ['pos', 'kds'])
        )
      )
      .limit(1);
    // A terminal with no location cannot be scoped to one, so it cannot act.
    if (!terminal || !terminal.locationId) throw refuse();
    // A gateway serves one location. A terminal row that says otherwise is inconsistent data, and
    // acting on it would let that terminal reach a location its gateway does not serve.
    if (gateway.locationId && terminal.locationId !== gateway.locationId) throw refuse();

    return {
      gatewayId: gateway.id,
      terminalId: terminal.id,
      terminalType: terminal.deviceType as 'pos' | 'kds',
      tenantId: terminal.tenantId,
      locationId: terminal.locationId,
      kitchenStationId: terminal.kitchenStationId ?? null,
    };
  }

  private recordFailure(key: string, now: number): void {
    let window = this.failures.get(key);
    if (!window || window.resetAt <= now) {
      this.prune(now);
      window = { count: 0, resetAt: now + TERMINAL_AUTH_FAILURE_WINDOW_MS };
      this.failures.set(key, window);
    }
    window.count += 1;
  }

  private prune(now: number): void {
    if (this.failures.size < 1000) return;
    for (const [key, w] of this.failures) if (w.resetAt <= now) this.failures.delete(key);
  }
}
