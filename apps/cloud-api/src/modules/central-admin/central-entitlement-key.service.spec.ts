import { BadRequestException, ConflictException } from '@nestjs/common';
import { CentralEntitlementKeyService } from './central-entitlement-key.service';
import { Ed25519Service } from '../subscription/crypto/ed25519.service';
import { chain } from './test-helpers';

describe('CentralEntitlementKeyService', () => {
  let db: any;
  let ed25519: Ed25519Service;
  let config: { get: jest.Mock };
  let service: CentralEntitlementKeyService;

  beforeEach(() => {
    db = { select: jest.fn(), insert: jest.fn(), update: jest.fn() };
    ed25519 = new Ed25519Service();
    config = { get: jest.fn().mockReturnValue('dev-key-1') };
    service = new CentralEntitlementKeyService(db, ed25519, config as any);
  });

  describe('list', () => {
    it('maps rows to the view shape and never includes private key material', async () => {
      const row = {
        id: 'k1',
        keyId: 'entk_1_aaaa',
        publicKey: 'base64pub',
        algorithm: 'Ed25519',
        isActive: true,
        rotatedAt: null,
        createdAt: new Date('2026-08-01'),
      };
      db.select.mockReturnValueOnce(chain([row]));

      const result = await service.list();

      expect(result).toEqual([
        {
          id: 'k1',
          keyId: 'entk_1_aaaa',
          algorithm: 'Ed25519',
          isActive: true,
          rotatedAt: null,
          createdAt: row.createdAt,
        },
      ]);
      // No key ever has a `publicKey`/`privateKey` field surfaced by list()
      expect(Object.keys(result[0])).not.toContain('publicKey');
      expect(Object.keys(result[0])).not.toContain('privateKey');
    });
  });

  describe('rotate', () => {
    it('generates a real Ed25519 keypair, inserts the public half as active, and returns the private half once', async () => {
      db.insert.mockReturnValueOnce({ values: () => chain(undefined) });

      const result = await service.rotate();

      expect(result.keyId).toMatch(/^entk_\d+_[0-9a-f]{8}$/);
      expect(typeof result.publicKey).toBe('string');
      expect(typeof result.privateKey).toBe('string');
      expect(result.publicKey.length).toBeGreaterThan(0);
      expect(result.privateKey.length).toBeGreaterThan(0);
      expect(result.algorithm).toBe('Ed25519');
      expect(result.warning).toMatch(/not stored anywhere server-side/);

      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it('inserts only the public key into the DB, never the private key', async () => {
      let insertedValues: any = null;
      db.insert.mockReturnValueOnce({
        values: (v: any) => {
          insertedValues = v;
          return chain(undefined);
        },
      });

      const result = await service.rotate();

      expect(insertedValues).toMatchObject({
        keyId: result.keyId,
        publicKey: result.publicKey,
        algorithm: 'Ed25519',
        isActive: true,
      });
      expect(insertedValues.privateKey).toBeUndefined();
      expect(JSON.stringify(insertedValues)).not.toContain(result.privateKey);
    });

    it('produces a signature the corresponding public key can verify (real Ed25519 primitives, not stubs)', async () => {
      db.insert.mockReturnValueOnce({ values: () => chain(undefined) });
      const result = await service.rotate();

      const signature = ed25519.sign(result.privateKey, 'hello-rotation');
      expect(ed25519.verify(result.publicKey, 'hello-rotation', signature)).toBe(true);
    });

    it('does not deactivate any existing key (overlap window preserved)', async () => {
      db.insert.mockReturnValueOnce({ values: () => chain(undefined) });
      await service.rotate();
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('retire', () => {
    it('refuses to retire the currently-configured signing key', async () => {
      config.get.mockReturnValue('dev-key-1');
      await expect(service.retire('dev-key-1')).rejects.toBeInstanceOf(ConflictException);
      expect(db.select).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('throws BadRequestException for an unknown key_id', async () => {
      config.get.mockReturnValue('dev-key-1');
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.retire('entk_999_ffff')).rejects.toBeInstanceOf(BadRequestException);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('deactivates a non-current key and sets rotatedAt', async () => {
      config.get.mockReturnValue('dev-key-1');
      db.select.mockReturnValueOnce(chain([{ id: 'k2', keyId: 'entk_1_bbbb', isActive: true }]));
      const updatedRow = {
        id: 'k2',
        keyId: 'entk_1_bbbb',
        algorithm: 'Ed25519',
        isActive: false,
        rotatedAt: new Date('2026-08-17'),
        createdAt: new Date('2026-01-01'),
      };
      db.update.mockReturnValueOnce({ set: () => chain([updatedRow]) });

      const result = await service.retire('entk_1_bbbb');

      expect(result.isActive).toBe(false);
      expect(result.rotatedAt).toEqual(new Date('2026-08-17'));
    });
  });
});
