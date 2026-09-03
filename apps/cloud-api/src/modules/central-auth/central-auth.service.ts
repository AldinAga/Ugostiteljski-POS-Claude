import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { eq } from 'drizzle-orm';
import { centralAdminUsers } from '../../database/schema';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { MfaEncryptionService } from '../../common/security/mfa-encryption.service';
import { CentralAuthTotpService } from './central-auth-totp.service';
import { randomUUID, createHash } from 'crypto';

export interface CentralAdminTokenPayload {
  centralAdminId: string;
  scope: 'central_admin';
  tokenType: 'access';
  jti: string;
  legacy?: boolean;
}

/**
 * Narrow, short-lived token issued after a correct email+password when the
 * account has MFA enabled. It carries a DIFFERENT scope than the real access
 * token, so CentralAuthGuard (which only accepts `scope: 'central_admin'`)
 * rejects it outright — it cannot be used against any real /central/* route,
 * only against POST /central/auth/mfa/verify.
 */
export interface CentralAdminMfaPendingTokenPayload {
  centralAdminId: string;
  scope: 'central_admin_mfa_pending';
  tokenType: 'mfa-pending';
  jti: string;
}

type RawCentralTokenPayload = {
  centralAdminId?: string;
  scope?: 'central_admin' | 'central_admin_mfa_pending';
  tokenType?: 'access' | 'ws-ticket' | 'mfa-pending';
  jti?: string;
};

export type CentralLoginResult =
  | { token: string; expiresIn: number; mfaRequired?: false }
  | { mfaRequired: true; pendingToken: string; expiresIn: number };

const DEFAULT_ACCESS_TTL_SECONDS = 3600;
const MFA_PENDING_TTL_SECONDS = 300; // 5 minutes — just long enough to type a 6-digit code

/**
 * Auth for the central-admin identity space (Phase 7), completely separate from tenant
 * employee auth: a distinct table (central_admin_users), a distinct JwtService instance
 * signed with CENTRAL_JWT_SECRET (registered locally in CentralAuthModule, not the tenant
 * JwtModule from AuthModule), and a distinct `scope: 'central_admin'` claim. This means a
 * tenant employee's access token can never be replayed against /central/* routes, and a
 * central admin's token can never be replayed against tenant-scoped routes.
 *
 * Phase 8: adds RFC 6238 TOTP-based MFA, gated on `centralAdminUsers.mfaEnabled`. When
 * MFA is enabled, login() no longer returns a usable access token directly — it returns a
 * narrowly-scoped pending token that must be exchanged via verifyMfaLogin() together with
 * a valid 6-digit code.
 */
@Injectable()
export class CentralAuthService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly jwtService: JwtService,
    private readonly passwordHasher: PasswordHasherService,
    private readonly mfaEncryption: MfaEncryptionService,
    private readonly totp: CentralAuthTotpService
  ) {}

  async login(email: string, password: string): Promise<CentralLoginResult> {
    const user = await this.findActiveUserByEmail(email);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await this.passwordHasher.verify(password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.mfaEnabled) {
      const pendingToken = this.jwtService.sign(
        {
          centralAdminId: user.id,
          scope: 'central_admin_mfa_pending',
          tokenType: 'mfa-pending',
          jti: randomUUID(),
        } satisfies CentralAdminMfaPendingTokenPayload,
        { expiresIn: MFA_PENDING_TTL_SECONDS }
      );
      return { mfaRequired: true, pendingToken, expiresIn: MFA_PENDING_TTL_SECONDS };
    }

    return this.issueAccessToken(user.id);
  }

  /**
   * Step 2 of MFA login: exchanges a pending token + a valid TOTP code for a
   * real access token. Rejects tokens that aren't the pending-MFA scope, so
   * a real access token (or a tampered one) can't be replayed here either.
   */
  async verifyMfaLogin(
    pendingToken: string,
    code: string
  ): Promise<{ token: string; expiresIn: number }> {
    const decoded = this.verifyPendingToken(pendingToken);
    if (!decoded) {
      throw new UnauthorizedException('Invalid or expired MFA session');
    }

    const user = await this.findUserById(decoded.centralAdminId);
    if (!user || !user.isActive || !user.mfaEnabled || !user.mfaSecret) {
      throw new UnauthorizedException('Invalid or expired MFA session');
    }

    const secret = this.mfaEncryption.decrypt(user.mfaSecret);
    if (!this.totp.verify(code, secret)) {
      throw new UnauthorizedException('Invalid MFA code');
    }

    return this.issueAccessToken(user.id);
  }

  /**
   * Step 1 of enabling MFA: generates a new secret, stores it encrypted
   * against the account in "pending" state (mfaEnabled stays false — a typo
   * during setup can't lock anyone out), and returns the secret + an
   * otpauth:// URI for the frontend to render as a QR code. Calling this
   * again before confirm() simply overwrites the pending secret.
   *
   * If MFA is ALREADY enabled, a valid `currentCode` is required before the
   * secret can be replaced — otherwise mere possession of a still-valid
   * access token (e.g. a leaked/stolen short-lived token) would be enough to
   * silently plant an attacker-controlled MFA secret on an already-protected
   * account, with mfaEnabled staying true the whole time so the legitimate
   * owner has no visible sign anything changed until their authenticator app
   * stops working. This mirrors disableMfa's existing code requirement.
   */
  async setupMfa(
    centralAdminId: string,
    currentCode?: string
  ): Promise<{ secret: string; otpauthUri: string }> {
    const user = await this.findUserById(centralAdminId);
    if (!user) {
      throw new UnauthorizedException('Unknown central admin account');
    }

    if (user.mfaEnabled) {
      if (!currentCode || !user.mfaSecret) {
        throw new UnauthorizedException(
          'Current MFA code is required to replace an active MFA secret'
        );
      }
      const existingSecret = this.mfaEncryption.decrypt(user.mfaSecret);
      if (!this.totp.verify(currentCode, existingSecret)) {
        throw new UnauthorizedException('Invalid MFA code');
      }
    }

    const secret = this.totp.generateSecret();
    const encrypted = this.mfaEncryption.encrypt(secret);
    await this.db
      .update(centralAdminUsers)
      .set({ mfaSecret: encrypted, updatedAt: new Date() })
      .where(eq(centralAdminUsers.id, centralAdminId));

    return { secret, otpauthUri: this.totp.buildOtpAuthUri(user.email, secret) };
  }

  /**
   * Step 2 of enabling MFA: verifies a real code against the pending secret
   * from setupMfa(), and only then flips mfaEnabled to true.
   */
  async confirmMfa(centralAdminId: string, code: string): Promise<{ enabled: true }> {
    const user = await this.findUserById(centralAdminId);
    if (!user?.mfaSecret) {
      throw new BadRequestException('Call POST /central/auth/mfa/setup first');
    }

    const secret = this.mfaEncryption.decrypt(user.mfaSecret);
    if (!this.totp.verify(code, secret)) {
      throw new UnauthorizedException('Invalid MFA code');
    }

    await this.db
      .update(centralAdminUsers)
      .set({ mfaEnabled: true, updatedAt: new Date() })
      .where(eq(centralAdminUsers.id, centralAdminId));

    return { enabled: true };
  }

  /**
   * Disables MFA. Requires a currently-valid TOTP code, not just the bearer
   * token — otherwise a stolen/leaked session token alone would be able to
   * turn off the account's second factor.
   */
  async disableMfa(centralAdminId: string, code: string): Promise<{ enabled: false }> {
    const user = await this.findUserById(centralAdminId);
    if (!user?.mfaEnabled || !user.mfaSecret) {
      throw new BadRequestException('MFA is not enabled on this account');
    }

    const secret = this.mfaEncryption.decrypt(user.mfaSecret);
    if (!this.totp.verify(code, secret)) {
      throw new UnauthorizedException('Invalid MFA code');
    }

    await this.db
      .update(centralAdminUsers)
      .set({ mfaEnabled: false, mfaSecret: null, updatedAt: new Date() })
      .where(eq(centralAdminUsers.id, centralAdminId));

    return { enabled: false };
  }

  verifyToken(token: string): CentralAdminTokenPayload | null {
    try {
      const decoded = this.jwtService.verify<RawCentralTokenPayload>(token);
      if (!decoded?.centralAdminId || decoded.scope !== 'central_admin') return null;
      if (decoded.tokenType !== undefined && decoded.tokenType !== 'access') return null;
      if (decoded.tokenType === 'access' && !decoded.jti) return null;
      return {
        centralAdminId: decoded.centralAdminId,
        scope: 'central_admin',
        tokenType: 'access',
        jti:
          decoded.jti ??
          `legacy:${createHash('sha256').update(token).digest('base64url')}`,
        ...(decoded.tokenType === undefined ? { legacy: true } : {}),
      };
    } catch {
      return null;
    }
  }

  private verifyPendingToken(token: string): CentralAdminMfaPendingTokenPayload | null {
    try {
      const decoded = this.jwtService.verify<RawCentralTokenPayload>(token);
      if (
        !decoded?.centralAdminId ||
        decoded.scope !== 'central_admin_mfa_pending' ||
        decoded.tokenType !== 'mfa-pending' ||
        !decoded.jti
      ) {
        return null;
      }
      return {
        centralAdminId: decoded.centralAdminId,
        scope: 'central_admin_mfa_pending',
        tokenType: 'mfa-pending',
        jti: decoded.jti,
      };
    } catch {
      return null;
    }
  }

  async getCurrentUser(centralAdminId: string): Promise<{
    id: string;
    email: string;
    displayName: string | null;
    role: 'super_admin' | 'support';
  }> {
    const user = await this.findUserById(centralAdminId);
    if (!user) throw new UnauthorizedException('Unknown central admin account');
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName ?? null,
      role: user.role,
    };
  }

  private issueAccessToken(centralAdminId: string): { token: string; expiresIn: number } {
    const expiresIn = Number(process.env.CENTRAL_JWT_TTL_SECONDS ?? DEFAULT_ACCESS_TTL_SECONDS);
    const token = this.jwtService.sign(
      {
        centralAdminId,
        scope: 'central_admin',
        tokenType: 'access',
        jti: randomUUID(),
      } satisfies CentralAdminTokenPayload,
      { expiresIn }
    );
    return { token, expiresIn };
  }

  private async findActiveUserByEmail(email: string): Promise<any | null> {
    const [user] = await this.db
      .select()
      .from(centralAdminUsers)
      .where(eq(centralAdminUsers.email, email.toLowerCase().trim()))
      .limit(1);
    if (!user || !user.isActive) return null;
    return user;
  }

  /**
   * Filters on isActive so a deactivated admin's still-valid (unexpired)
   * access token can't keep working for MFA setup/confirm/disable — mirrors
   * findActiveUserByEmail's isActive check used by login(). Every current
   * caller (setupMfa/confirmMfa/disableMfa/verifyMfaLogin) wants an active
   * user only; there is no legitimate case for looking up a deactivated
   * admin through this method.
   */
  private async findUserById(id: string): Promise<any | null> {
    const [user] = await this.db
      .select()
      .from(centralAdminUsers)
      .where(eq(centralAdminUsers.id, id))
      .limit(1);
    if (!user || !user.isActive) return null;
    return user;
  }
}
