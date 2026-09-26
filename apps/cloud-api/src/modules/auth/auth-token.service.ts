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
}

export interface WsTicketPayload {
  employeeId: string;
  tenantId: string;
  tokenType: 'ws-ticket';
  jti: string;
}

type RawTenantTokenPayload = Omit<AccessTokenPayload, 'tokenType' | 'jti' | 'legacy'> & {
  tokenType?: 'access' | 'ws-ticket' | 'mfa-pending';
  jti?: string;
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

  async verifyWsTicket(token: string): Promise<WsTicketPayload | null> {
    if (!this.wsTicketStore) return null;
    try {
      const decoded = this.jwtService.verify<RawTenantTokenPayload>(token);
      if (
        !decoded?.employeeId ||
        !decoded?.tenantId ||
        decoded.tokenType !== 'ws-ticket' ||
        !decoded.jti
      ) {
        return null;
      }
      if (!(await this.wsTicketStore.consume(decoded.jti))) return null;
      return {
        employeeId: decoded.employeeId,
        tenantId: decoded.tenantId,
        tokenType: 'ws-ticket',
        jti: decoded.jti,
      };
    } catch {
      return null;
    }
  }

  /** Transition verifier: legacy/untyped access, typed access, or one-use ticket. */
  async verifyWebSocketToken(token: string): Promise<AccessTokenPayload | WsTicketPayload | null> {
    const access = this.verifyAccessToken(token);
    if (access) return access;
    return this.verifyWsTicket(token);
  }

  private legacySessionId(token: string): string {
    return `legacy:${createHash('sha256').update(token).digest('base64url')}`;
  }
}
