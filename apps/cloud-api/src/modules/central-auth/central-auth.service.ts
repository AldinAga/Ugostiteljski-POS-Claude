import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { eq } from 'drizzle-orm';
import { centralAdminUsers } from '../../database/schema';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

export interface CentralAdminTokenPayload {
  centralAdminId: string;
  scope: 'central_admin';
}

const DEFAULT_ACCESS_TTL_SECONDS = 3600;

/**
 * Auth for the central-admin identity space (Phase 7), completely separate from tenant
 * employee auth: a distinct table (central_admin_users), a distinct JwtService instance
 * signed with CENTRAL_JWT_SECRET (registered locally in CentralAuthModule, not the tenant
 * JwtModule from AuthModule), and a distinct `scope: 'central_admin'` claim. This means a
 * tenant employee's access token can never be replayed against /central/* routes, and a
 * central admin's token can never be replayed against tenant-scoped routes.
 */
@Injectable()
export class CentralAuthService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly jwtService: JwtService,
    private readonly passwordHasher: PasswordHasherService,
  ) {}

  async login(email: string, password: string): Promise<{ token: string; expiresIn: number }> {
    const [user] = await this.db
      .select()
      .from(centralAdminUsers)
      .where(eq(centralAdminUsers.email, email.toLowerCase().trim()))
      .limit(1);

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await this.passwordHasher.verify(password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const expiresIn = Number(process.env.CENTRAL_JWT_TTL_SECONDS ?? DEFAULT_ACCESS_TTL_SECONDS);
    const token = this.jwtService.sign(
      { centralAdminId: user.id, scope: 'central_admin' } satisfies CentralAdminTokenPayload,
      { expiresIn },
    );
    return { token, expiresIn };
  }

  verifyToken(token: string): CentralAdminTokenPayload | null {
    try {
      const decoded = this.jwtService.verify<CentralAdminTokenPayload>(token);
      if (!decoded?.centralAdminId || decoded.scope !== 'central_admin') return null;
      return { centralAdminId: decoded.centralAdminId, scope: 'central_admin' };
    } catch {
      return null;
    }
  }
}
