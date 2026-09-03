import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException, BadRequestException } from '@nestjs/common';
import { authenticator } from 'otplib';
import { chain } from '../central-admin/test-helpers';
import { CentralAuthService } from './central-auth.service';
import { MfaEncryptionService } from '../../common/security/mfa-encryption.service';
import { CentralAuthTotpService } from './central-auth-totp.service';

const TEST_MFA_KEY = 'b'.repeat(64);

describe('CentralAuthService — MFA', () => {
  let db: any;
  let jwtService: JwtService;
  let passwordHasher: any;
  let mfaEncryption: MfaEncryptionService;
  let totp: CentralAuthTotpService;
  let service: CentralAuthService;

  const baseUser = {
    id: 'admin-1',
    email: 'central-admin@ugostiteljski-pos.local',
    passwordHash: 'irrelevant-hashed-value',
    isActive: true,
    mfaEnabled: false,
    mfaSecret: null as string | null,
    displayName: 'Central Admin',
    role: 'super_admin' as const,
  };

  beforeEach(() => {
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = TEST_MFA_KEY;
    db = { select: jest.fn(), update: jest.fn() };
    jwtService = new JwtService({ secret: 'central-test-secret-do-not-use-in-prod' });
    passwordHasher = { verify: jest.fn() };
    mfaEncryption = new MfaEncryptionService();
    totp = new CentralAuthTotpService();
    service = new CentralAuthService(db, jwtService, passwordHasher, mfaEncryption, totp);
  });

  describe('login() — no MFA', () => {
    it('returns a real access token for correct credentials on a non-MFA account', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser }]));
      passwordHasher.verify.mockResolvedValueOnce(true);

      const result = await service.login(baseUser.email, 'correct-password');

      expect(result).toHaveProperty('token');
      expect((result as any).mfaRequired).toBeFalsy();
      const decoded = jwtService.verify((result as any).token);
      expect(decoded).toMatchObject({
        centralAdminId: 'admin-1',
        scope: 'central_admin',
        tokenType: 'access',
        jti: expect.any(String),
      });
    });

    it('rejects an unknown email', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.login('nobody@x.com', 'pw')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });

    it('rejects an inactive account', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser, isActive: false }]));
      await expect(service.login(baseUser.email, 'pw')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });

    it('rejects an incorrect password', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser }]));
      passwordHasher.verify.mockResolvedValueOnce(false);
      await expect(service.login(baseUser.email, 'wrong')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });

    it('accepts legacy untyped access tokens but rejects typed non-access tokens', () => {
      const legacy = jwtService.sign({ centralAdminId: 'admin-1', scope: 'central_admin' });
      expect(service.verifyToken(legacy)).toMatchObject({ tokenType: 'access', legacy: true });

      for (const tokenType of ['mfa-pending', 'ws-ticket'] as const) {
        const token = jwtService.sign({
          centralAdminId: 'admin-1',
          scope: 'central_admin',
          tokenType,
          jti: `jti-${tokenType}`,
        });
        expect(service.verifyToken(token)).toBeNull();
      }
    });

    it('returns the real schema-backed current-user shape', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser }]));
      await expect(service.getCurrentUser('admin-1')).resolves.toEqual({
        id: 'admin-1',
        email: baseUser.email,
        displayName: 'Central Admin',
        role: 'super_admin',
      });
    });
  });

  describe('setup -> confirm -> enabled flow', () => {
    it('rejects setupMfa/confirmMfa/disableMfa for a deactivated account even with a still-valid centralAdminId', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser, isActive: false }]));
      await expect(service.setupMfa('admin-1')).rejects.toBeInstanceOf(UnauthorizedException);

      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, isActive: false, mfaSecret: 'irrelevant' }])
      );
      await expect(service.confirmMfa('admin-1', '123456')).rejects.toBeInstanceOf(
        BadRequestException
      );

      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, isActive: false, mfaEnabled: true, mfaSecret: 'irrelevant' }])
      );
      await expect(service.disableMfa('admin-1', '123456')).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('setupMfa generates and persists a pending secret without enabling MFA', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser }]));
      const setSpy = jest.fn((_fields: Record<string, any>) => chain(undefined));
      db.update.mockReturnValueOnce({ set: setSpy });

      const result = await service.setupMfa('admin-1');

      expect(result.secret).toMatch(/^[A-Z2-7]+=*$/);
      expect(result.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
      expect(setSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mfaSecret: expect.any(String) })
      );
      // The persisted value must be the ENCRYPTED secret, not the plaintext one.
      const persisted = setSpy.mock.calls[0][0].mfaSecret;
      expect(persisted).not.toBe(result.secret);
      expect(mfaEncryption.decrypt(persisted)).toBe(result.secret);
    });

    it('confirmMfa with the right code flips mfaEnabled to true', async () => {
      const secret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(secret);
      db.select.mockReturnValueOnce(chain([{ ...baseUser, mfaSecret: encrypted }]));
      const setSpy = jest.fn(() => chain(undefined));
      db.update.mockReturnValueOnce({ set: setSpy });

      const code = authenticator.generate(secret);
      const result = await service.confirmMfa('admin-1', code);

      expect(result).toEqual({ enabled: true });
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ mfaEnabled: true }));
    });

    it('confirmMfa with the wrong code is rejected and does NOT enable MFA', async () => {
      const secret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(secret);
      db.select.mockReturnValueOnce(chain([{ ...baseUser, mfaSecret: encrypted }]));

      await expect(service.confirmMfa('admin-1', '000000')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('confirmMfa without a prior setupMfa call is rejected', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser, mfaSecret: null }]));
      await expect(service.confirmMfa('admin-1', '123456')).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('setupMfa on an account with MFA already enabled requires the CURRENT code and rejects without one', async () => {
      const existingSecret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(existingSecret);
      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, mfaEnabled: true, mfaSecret: encrypted }])
      );

      await expect(service.setupMfa('admin-1')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('setupMfa on an account with MFA already enabled rejects a WRONG current code without overwriting the secret', async () => {
      const existingSecret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(existingSecret);
      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, mfaEnabled: true, mfaSecret: encrypted }])
      );

      await expect(service.setupMfa('admin-1', '000000')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('setupMfa on an account with MFA already enabled succeeds and rotates the secret given the CURRENT valid code', async () => {
      const existingSecret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(existingSecret);
      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, mfaEnabled: true, mfaSecret: encrypted }])
      );
      const setSpy = jest.fn(() => chain(undefined));
      db.update.mockReturnValueOnce({ set: setSpy });

      const currentCode = authenticator.generate(existingSecret);
      const result = await service.setupMfa('admin-1', currentCode);

      expect(result.secret).not.toBe(existingSecret);
      expect(setSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mfaSecret: expect.any(String) })
      );
    });

    it('a full login now requires the MFA step, and the pending token cannot be used as a real access token', async () => {
      const secret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(secret);
      const enabledUser = { ...baseUser, mfaEnabled: true, mfaSecret: encrypted };

      db.select.mockReturnValueOnce(chain([enabledUser]));
      passwordHasher.verify.mockResolvedValueOnce(true);

      const loginResult = await service.login(baseUser.email, 'correct-password');
      expect((loginResult as any).mfaRequired).toBe(true);
      const pendingToken = (loginResult as any).pendingToken;
      expect(typeof pendingToken).toBe('string');

      // Pending token's scope must NOT be the real 'central_admin' scope.
      const decoded: any = jwtService.verify(pendingToken);
      expect(decoded.scope).toBe('central_admin_mfa_pending');
      expect(service.verifyToken(pendingToken)).toBeNull(); // rejected by the real-token verifier

      // Step 2: exchange pendingToken + code for a real token.
      db.select.mockReturnValueOnce(chain([enabledUser]));
      const code = authenticator.generate(secret);
      const verifyResult = await service.verifyMfaLogin(pendingToken, code);
      expect(verifyResult).toHaveProperty('token');
      expect(service.verifyToken(verifyResult.token)).toMatchObject({ centralAdminId: 'admin-1' });
    });

    it('verifyMfaLogin rejects a wrong code', async () => {
      const secret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(secret);
      const enabledUser = { ...baseUser, mfaEnabled: true, mfaSecret: encrypted };
      const pendingToken = jwtService.sign(
        {
          centralAdminId: 'admin-1',
          scope: 'central_admin_mfa_pending',
          tokenType: 'mfa-pending',
          jti: 'pending-jti',
        },
        { expiresIn: 300 }
      );

      db.select.mockReturnValueOnce(chain([enabledUser]));
      await expect(service.verifyMfaLogin(pendingToken, '000000')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });

    it('verifyMfaLogin rejects a real access token used in place of a pending token', async () => {
      const realToken = jwtService.sign(
        {
          centralAdminId: 'admin-1',
          scope: 'central_admin',
          tokenType: 'access',
          jti: 'access-jti',
        },
        { expiresIn: 3600 }
      );
      await expect(service.verifyMfaLogin(realToken, '123456')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });

    it('verifyMfaLogin requires mfa-pending tokenType as well as the pending scope', async () => {
      const untypedPending = jwtService.sign(
        {
          centralAdminId: 'admin-1',
          scope: 'central_admin_mfa_pending',
          jti: 'pending-jti',
        },
        { expiresIn: 300 }
      );
      await expect(service.verifyMfaLogin(untypedPending, '123456')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });

    it('verifyMfaLogin rejects an expired pending token', async () => {
      const pendingToken = jwtService.sign(
        {
          centralAdminId: 'admin-1',
          scope: 'central_admin_mfa_pending',
          tokenType: 'mfa-pending',
          jti: 'pending-jti',
        },
        { expiresIn: '0s' }
      );
      await new Promise((r) => setTimeout(r, 50));
      await expect(service.verifyMfaLogin(pendingToken, '123456')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
    });
  });

  describe('disableMfa()', () => {
    it('requires a valid current TOTP code, not just the caller identity', async () => {
      const secret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(secret);
      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, mfaEnabled: true, mfaSecret: encrypted }])
      );

      await expect(service.disableMfa('admin-1', '000000')).rejects.toBeInstanceOf(
        UnauthorizedException
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('disables MFA and clears the stored secret given a correct code', async () => {
      const secret = totp.generateSecret();
      const encrypted = mfaEncryption.encrypt(secret);
      db.select.mockReturnValueOnce(
        chain([{ ...baseUser, mfaEnabled: true, mfaSecret: encrypted }])
      );
      const setSpy = jest.fn(() => chain(undefined));
      db.update.mockReturnValueOnce({ set: setSpy });

      const code = authenticator.generate(secret);
      const result = await service.disableMfa('admin-1', code);

      expect(result).toEqual({ enabled: false });
      expect(setSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mfaEnabled: false, mfaSecret: null })
      );
    });

    it('rejects disabling MFA on an account that does not have it enabled', async () => {
      db.select.mockReturnValueOnce(chain([{ ...baseUser, mfaEnabled: false, mfaSecret: null }]));
      await expect(service.disableMfa('admin-1', '123456')).rejects.toBeInstanceOf(
        BadRequestException
      );
    });
  });
});
