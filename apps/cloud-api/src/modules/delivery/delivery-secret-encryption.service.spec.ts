import { DeliverySecretEncryptionService } from './delivery-secret-encryption.service';

describe('DeliverySecretEncryptionService', () => {
  it('round-trips a plaintext secret through encrypt/decrypt', () => {
    const svc = new DeliverySecretEncryptionService();
    const encrypted = svc.encrypt('super-secret-wolt-webhook-key');
    expect(encrypted).not.toContain('super-secret-wolt-webhook-key');
    expect(svc.decrypt(encrypted)).toBe('super-secret-wolt-webhook-key');
  });

  it('produces a different ciphertext each time (random IV)', () => {
    const svc = new DeliverySecretEncryptionService();
    const a = svc.encrypt('same-plaintext');
    const b = svc.encrypt('same-plaintext');
    expect(a).not.toBe(b);
    expect(svc.decrypt(a)).toBe('same-plaintext');
    expect(svc.decrypt(b)).toBe('same-plaintext');
  });

  // The old tamper overwrote the last ciphertext byte with 0xff: with probability 1/256 that byte
  // already was 0xff, the "tampered" value equalled the original and decrypt rightly succeeded
  // (the flaky CI failure). XOR 0xff on one byte ALWAYS changes it.
  const flipByte = (hex: string, index: number): string => {
    const buf = Buffer.from(hex, 'hex');
    buf[index] ^= 0xff;
    return buf.toString('hex');
  };
  const parts = (svc: DeliverySecretEncryptionService) => {
    const [iv, tag, data] = svc.encrypt('a-real-secret').split(':');
    return { iv, tag, data };
  };

  it.each([
    ['auth tag, first byte', (p: any) => `${p.iv}:${flipByte(p.tag, 0)}:${p.data}`],
    ['auth tag, last byte', (p: any) => `${p.iv}:${flipByte(p.tag, 15)}:${p.data}`],
    ['ciphertext, first byte', (p: any) => `${p.iv}:${p.tag}:${flipByte(p.data, 0)}`],
    [
      'ciphertext, last byte',
      (p: any) => `${p.iv}:${p.tag}:${flipByte(p.data, p.data.length / 2 - 1)}`,
    ],
    ['iv, first byte', (p: any) => `${flipByte(p.iv, 0)}:${p.tag}:${p.data}`],
  ])('rejects a tampered value (%s), on every one of 500 random encryptions', (_n, tamper) => {
    const svc = new DeliverySecretEncryptionService();
    for (let i = 0; i < 500; i++) {
      const p = parts(svc);
      expect(() => svc.decrypt(tamper(p))).toThrow();
    }
  });

  it('the untampered value still decrypts (the loop above is not rejecting everything)', () => {
    const svc = new DeliverySecretEncryptionService();
    for (let i = 0; i < 50; i++) {
      const p = parts(svc);
      expect(svc.decrypt(`${p.iv}:${p.tag}:${p.data}`)).toBe('a-real-secret');
    }
  });
});
