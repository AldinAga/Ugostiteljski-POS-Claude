import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

const DEFAULT_ACCESS_TTL_SECONDS = 900;

export interface AccessTokenPayload {
  employeeId: string;
  tenantId: string;
}

@Injectable()
export class AuthTokenService {
  constructor(private readonly jwtService: JwtService) {}

  issueAccessToken(employeeId: string, tenantId: string): { token: string; expiresIn: number } {
    const expiresIn = Number(process.env.JWT_ACCESS_TTL_SECONDS ?? DEFAULT_ACCESS_TTL_SECONDS);
    const token = this.jwtService.sign(
      { employeeId, tenantId } satisfies AccessTokenPayload,
      { expiresIn },
    );
    return { token, expiresIn };
  }

  verifyAccessToken(token: string): AccessTokenPayload | null {
    try {
      const decoded = this.jwtService.verify<AccessTokenPayload>(token);
      if (!decoded?.employeeId || !decoded?.tenantId) return null;
      return { employeeId: decoded.employeeId, tenantId: decoded.tenantId };
    } catch {
      return null;
    }
  }
}
