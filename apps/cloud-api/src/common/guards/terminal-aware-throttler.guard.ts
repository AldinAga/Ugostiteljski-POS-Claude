import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * The global per-caller rate limit, keyed on the terminal when there is an authenticated one.
 *
 * Every till and kitchen screen of a restaurant reaches the cloud from its gateway's one address.
 * Keyed on the address (the default), a route limit such as login's 5 a minute would be shared by
 * the whole restaurant: one busy till would lock out the others. `request.gatewayTerminal` is set
 * only by GatewayTerminalGuard, which runs before this guard and only after the gateway
 * credential and the terminal's parentage were checked, so the key is never a client-chosen
 * value: an unauthenticated request cannot mint buckets by rotating a header.
 *
 * Everything else keeps the address as its key, exactly as before.
 */
@Injectable()
export class TerminalAwareThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const terminalId: unknown = req.gatewayTerminal?.terminalId;
    if (typeof terminalId === 'string' && terminalId) return `terminal:${terminalId}`;
    return req.ip;
  }
}
