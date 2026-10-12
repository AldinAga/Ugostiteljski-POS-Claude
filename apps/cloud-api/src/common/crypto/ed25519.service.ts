import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

/**
 * Ed25519 sign/verify wrapper around node:crypto.
 * Keys are stored and exchanged as base64 (raw 32-byte keys, or PEM).
 */
@Injectable()
export class Ed25519Service {
  /**
   * Generate a fresh Ed25519 key pair.
   * Returns base64-encoded raw public/private keys.
   */
  generateKeyPair(): { publicKey: string; privateKey: string } {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    };
  }

  /**
   * Sign a message with a base64-encoded PKCS8 private key.
   * Returns a base64 signature.
   */
  sign(privateKeyB64: string, message: string | Buffer): string {
    const keyDer = Buffer.from(privateKeyB64, 'base64');
    const privateKey = crypto.createPrivateKey({
      key: keyDer,
      format: 'der',
      type: 'pkcs8',
    });
    const data = typeof message === 'string' ? Buffer.from(message, 'utf8') : message;
    const signature = crypto.sign(null, data, privateKey);
    return signature.toString('base64');
  }

  /**
   * Verify a signature against a base64-encoded SPKI public key.
   */
  verify(publicKeyB64: string, message: string | Buffer, signatureB64: string): boolean {
    try {
      const keyDer = Buffer.from(publicKeyB64, 'base64');
      const publicKey = crypto.createPublicKey({
        key: keyDer,
        format: 'der',
        type: 'spki',
      });
      const data = typeof message === 'string' ? Buffer.from(message, 'utf8') : message;
      const signature = Buffer.from(signatureB64, 'base64');
      return crypto.verify(null, data, publicKey, signature);
    } catch {
      return false;
    }
  }

  /**
   * Derives the base64 SPKI public key from a base64 PKCS8 private key, so a deployment only
   * has to configure the private half.
   */
  publicKeyFromPrivate(privateKeyB64: string): string {
    const privateKey = crypto.createPrivateKey({
      key: Buffer.from(privateKeyB64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    return crypto
      .createPublicKey(privateKey)
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
  }

  /**
   * SHA-256 fingerprint of a base64 public key, hex-encoded.
   */
  fingerprint(publicKeyB64: string): string {
    return crypto.createHash('sha256').update(publicKeyB64).digest('hex');
  }
}
