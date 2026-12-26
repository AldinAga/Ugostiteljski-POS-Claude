import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'crypto';
import { Optional } from '@nestjs/common';
import { WsTicketStore } from './ws-ticket.store';

const DEFAULT_ACCESS_TTL_SECONDS = 900;

export interface AccessTokenPayload {
  employeeId: string;
  tenantId: string;
  tokenType: 'access';
  jti: string;
  legacy?: boolean;
  // Present only on QR-guest session tokens (GuestService.redeemTableToken): the one table
  // this guest is sitting at. Guest-request routes read the table from here and never from
  // the request body, and staff-only guest-request routes refuse any token that carries it
  // (requireStaffPrincipal in guest-requests/guest-principal.ts). Not refused globally: the
  // guest-ordering flow uses this same token on the menu and order routes.
  guestTableId?: string;
  /** Issue time in whole seconds (JWT `iat`); lets a sensitive action refuse an older session. */
  iat?: number;
}

export interface WsTicketPayload {
  employeeId: string;
  tenantId: string;
  tokenType: 'ws-ticket';
  jti: string;
  /** Issue time (seconds); lets a socket tell its session ended with a later credential change. */
  iat?: number;
}

/**
 * A ticket issued to a kitchen screen (a kds terminal behind a gateway). It has no employee: the
 * screen was authenticated by GatewayTerminalGuard, and the ticket carries what that established,
 * so the socket can be scoped to the screen's own location without a second lookup. The claims
 * are signed, so a client cannot widen them.
 */
export interface KdsTerminalWsTicketPayload {
  tenantId: string;
  tokenType: 'ws-ticket';
  jti: string;
  kdsTerminal: { terminalId: string; locationId: string };
}

type RawTenantTokenPayload = Omit<
  AccessTokenPayload,
  'tokenType' | 'jti' | 'legacy' | 'employeeId'
> & {
  employeeId?: string;
  tokenType?: 'access' | 'ws-ticket' | 'mfa-pending';
  jti?: string;
  kdsTerminal?: { terminalId?: unknown; locationId?: unknown };
};

const WS_TICKET_TTL_SECONDS = 30;

@Injectable()
export class AuthTokenService {
  constructor(
    private readonly jwtService: JwtService,
    @Optional() private readonly wsTicketStore?: WsTicketStore
  ) {}

  issueAccessToken(
    employeeId: string,
    tenantId: string,
    ttlSecondsOverride?: number,
    claims?: { guestTableId?: string }
  ): { token: string; expiresIn: number } {
    // Override exists for QR-guest sessions (guest.service.ts), whose realistic lifetime is
    // "one dining visit," not the short staff-shift TTL JWT_ACCESS_TTL_SECONDS is tuned for --
    // every other caller is unaffected since the param is optional and env behaviour unchanged.
    const expiresIn =
      ttlSecondsOverride ??
      Number(process.env.JWT_ACCESS_TTL_SECONDS ?? DEFAULT_ACCESS_TTL_SECONDS);
    const payload: AccessTokenPayload = {
      employeeId,
      tenantId,
      tokenType: 'access',
      jti: randomUUID(),
      ...(claims?.guestTableId ? { guestTableId: claims.guestTableId } : {}),
    };
    const token = this.jwtService.sign(payload, { expiresIn });
    return { token, expiresIn };
  }

  verifyAccessToken(token: string): AccessTokenPayload | null {
    try {
      const decoded = this.jwtService.verify<RawTenantTokenPayload>(token);
      if (!decoded?.employeeId || !decoded?.tenantId) return null;
      if (decoded.tokenType !== undefined && decoded.tokenType !== 'access') return null;
      if (decoded.tokenType === 'access' && !decoded.jti) return null;
      return {
        employeeId: decoded.employeeId,
        tenantId: decoded.tenantId,
        tokenType: 'access',
        jti: decoded.jti ?? this.legacySessionId(token),
        ...(decoded.tokenType === undefined ? { legacy: true } : {}),
        ...(typeof decoded.guestTableId === 'string' ? { guestTableId: decoded.guestTableId } : {}),
        ...(typeof decoded.iat === 'number' ? { iat: decoded.iat } : {}),
      };
    } catch {
      return null;
    }
  }

  async issueWsTicket(
    employeeId: string,
    tenantId: string
  ): Promise<{ ticket: string; expiresIn: number }> {
    if (!this.wsTicketStore) throw new Error('WebSocket ticket store is not configured');
    const jti = randomUUID();
    const ticket = this.jwtService.sign(
      { employeeId, tenantId, tokenType: 'ws-ticket', jti } satisfies WsTicketPayload,
      { expiresIn: WS_TICKET_TTL_SECONDS }
    );
    await this.wsTicketStore.register(jti, WS_TICKET_TTL_SECONDS);
    return { ticket, expiresIn: WS_TICKET_TTL_SECONDS };
  }

  async issueKdsTerminalWsTicket(
    tenantId: string,
    terminal: { terminalId: string; locationId: string }
  ): Promise<{ ticket: string; expiresIn: number }> {
    if (!this.wsTicketStore) throw new Error('WebSocket ticket store is not configured');
    const jti = randomUUID();
    const ticket = this.jwtService.sign(
      {
        tenantId,
        tokenType: 'ws-ticket',
        jti,
        kdsTerminal: { terminalId: terminal.terminalId, locationId: terminal.locationId },
      } satisfies KdsTerminalWsTicketPayload,
      { expiresIn: WS_TICKET_TTL_SECONDS }
    );
    await this.wsTicketStore.register(jti, WS_TICKET_TTL_SECONDS);
    return { ticket, expiresIn: WS_TICKET_TTL_SECONDS };
  }

  async verifyWsTicket(
    token: string
  ): Promise<WsTicketPayload | KdsTerminalWsTicketPayload | null> {
    if (!this.wsTicketStore) return null;
    try {
      const decoded = this.jwtService.verify<RawTenantTokenPayload>(token);
      if (!decoded?.tenantId || decoded.tokenType !== 'ws-ticket' || !decoded.jti) {
        return null;
      }
      const terminal = decoded.kdsTerminal;
      if (!decoded.employeeId) {
        // A kitchen-screen ticket: a terminal and its location instead of an employee. Anything
        // short of both ids is not a ticket.
        if (typeof terminal?.terminalId !== 'string' || typeof terminal?.locationId !== 'string') {
          return null;
        }
        if (!(await this.wsTicketStore.consume(decoded.jti))) return null;
        return {
          tenantId: decoded.tenantId,
          tokenType: 'ws-ticket',
          jti: decoded.jti,
          kdsTerminal: { terminalId: terminal.terminalId, locationId: terminal.locationId },
        };
      }
      // A ticket is an employee's or a terminal's, never both.
      if (terminal !== undefined) return null;
      if (!(await this.wsTicketStore.consume(decoded.jti))) return null;
      return {
        employeeId: decoded.employeeId,
        tenantId: decoded.tenantId,
        tokenType: 'ws-ticket',
        jti: decoded.jti,
        iat: decoded.iat,
      };
    } catch {
      return null;
    }
  }

  /** Transition verifier: legacy/untyped access, typed access, or one-use ticket. */
  async verifyWebSocketToken(
    token: string
  ): Promise<AccessTokenPayload | WsTicketPayload | KdsTerminalWsTicketPayload | null> {
    const access = this.verifyAccessToken(token);
    if (access) return access;
    return this.verifyWsTicket(token);
  }

  private legacySessionId(token: string): string {
    return `legacy:${createHash('sha256').update(token).digest('base64url')}`;
  }
}
