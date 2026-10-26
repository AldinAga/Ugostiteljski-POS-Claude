import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { and, eq, inArray } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { authenticateGateway, type AuthenticatedGateway } from './gateway-auth';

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
  /** When the cloud row was created: under 24 h old, it shares the new-terminal PIN budget. */
  terminalCreatedAt: Date | null;
}

export const TERMINAL_ID_HEADER = 'x-terminal-id';

/**
 * Body code of the 401 for a terminal the cloud refuses AFTER the gateway itself authenticated
 * (unknown, revoked, or not this gateway's). It is the only 401 that tells a till its own identity
 * is dead. A failed GATEWAY credential carries no code: that is the gateway's problem, not the
 * till's, and a till must not drop its credential because of it.
 */
export const TERMINAL_REFUSED_CODE = 'TERMINAL_REFUSED';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Failed terminal checks one address may make per window before it is answered 429. */
export const TERMINAL_AUTH_FAILURE_LIMIT = 20;
export const TERMINAL_AUTH_FAILURE_WINDOW_MS = 60_000;
/**
 * Failed GATEWAY credentials one address may make per window across all gateway ids. The
 * per-(address, gateway id) limit above is what a replaced gateway that keeps polling meets; this
 * much higher plain ceiling bounds a guesser who rotates the id it sends.
 */
export const TERMINAL_AUTH_IP_CEILING = 300;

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
 * Every authentication failure once a terminal id is presented is a 401 with the same message;
 * only a refused TERMINAL (the gateway authenticated) also carries the code TERMINAL_REFUSED. A
 * fault that is not a refusal (a database error) is a 503, never a 401: a short outage must not
 * read as 'your terminal is revoked'. This
 * guard runs BEFORE the throttler (the throttler's key needs the terminal it establishes), so it
 * counts its own failures, in process memory: wrong GATEWAY credentials per address and gateway id
 * under a higher per-address ceiling (answered 429
 * before any database work once past the limit), and a gateway's failed terminal checks per
 * gateway-and-terminal, so a revoked screen that keeps polling is refused alone. Without this,
 * the guard would be an unthrottled credential-guessing and database-lookup path.
 */
@Injectable()
export class GatewayTerminalGuard implements CanActivate {
  private readonly failures = new Map<string, FailureWindow>();

  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest();
    const response = context.switchToHttp().getResponse();
    const headers = request.headers ?? {};
    const rawTerminalId = headers[TERMINAL_ID_HEADER];
    if (rawTerminalId === undefined) return true;

    // Separate budgets, so one broken device can never lock out the others:
    //  - per ADDRESS AND GATEWAY ID, spent only by failures of the GATEWAY's own credential. A
    //    replaced gateway that is still switched on keeps polling with its dead credential;
    //    counted per address alone it would starve the new gateway behind the same NAT. A plain
    //    per-address ceiling (TERMINAL_AUTH_IP_CEILING, much higher) still bounds a guesser who
    //    rotates the id it sends. The id is a key only when it has the shape of one, so arbitrary
    //    headers cannot grow the map;
    //  - per GATEWAY AND TERMINAL, spent only after the gateway authenticated, by that one
    //    terminal's failures (a revoked screen that keeps polling). Every terminal of a
    //    restaurant shares the gateway's address, so counting terminal failures per address
    //    would let one stale screen shut the whole restaurant out.
    const ip = String(request.ip ?? 'unknown');
    const ipKey = `ip:${ip}`;
    const claimedGatewayId = headerValue(headers['x-device-id']);
    const gatewayKey = `ip:${ip}:gw:${
      claimedGatewayId && UUID_RE.test(claimedGatewayId)
        ? claimedGatewayId.toLowerCase()
        : 'malformed'
    }`;
    this.assertBelowLimit(ipKey, response, TERMINAL_AUTH_IP_CEILING);
    this.assertBelowLimit(gatewayKey, response);

    let gateway: AuthenticatedGateway;
    try {
      gateway = await authenticateGateway(
        this.db,
        claimedGatewayId,
        headerValue(headers['x-device-credential'])
      );
    } catch (err) {
      throw this.refusal(err, gatewayKey, ipKey);
    }

    const terminalId = headerValue(rawTerminalId);
    const terminalKey = `gw:${gateway.id}:t:${terminalId && UUID_RE.test(terminalId) ? terminalId.toLowerCase() : 'malformed'}`;
    this.assertBelowLimit(terminalKey, response);

    try {
      request.gatewayTerminal = await this.resolveTerminal(gateway, terminalId);
    } catch (err) {
      throw this.refusal(err, terminalKey);
    }

    const principal: GatewayTerminalPrincipal = request.gatewayTerminal;
    if (principal.terminalType === 'kds') request.tenantId = principal.tenantId;
    return true;
  }

  /** Counts an authentication refusal against `keys`; anything else (a database error) is not one. */
  private refusal(
    err: unknown,
    ...keys: string[]
  ): UnauthorizedException | ServiceUnavailableException {
    // Whatever went wrong must not be told apart by the caller.
    if (err instanceof UnauthorizedException) {
      const now = Date.now();
      for (const key of keys) this.recordFailure(key, now);
      return err;
    }
    return new ServiceUnavailableException('Device check unavailable');
  }

  private assertBelowLimit(key: string, response: any, limit = TERMINAL_AUTH_FAILURE_LIMIT): void {
    const now = Date.now();
    const window = this.failures.get(key);
    if (window && window.resetAt > now && window.count >= limit) {
      response?.header?.('Retry-After', String(Math.ceil((window.resetAt - now) / 1000)));
      throw new ThrottlerException();
    }
  }

  private async resolveTerminal(
    gateway: AuthenticatedGateway,
    terminalId: string | undefined
  ): Promise<GatewayTerminalPrincipal> {
    const refuse = () =>
      new UnauthorizedException({
        code: TERMINAL_REFUSED_CODE,
        message: 'Invalid device credential',
      });
    if (!terminalId || !UUID_RE.test(terminalId)) throw refuse();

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
        createdAt: schema.devices.createdAt,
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
      terminalCreatedAt: terminal.createdAt ?? null,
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
