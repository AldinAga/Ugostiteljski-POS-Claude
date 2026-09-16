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

  it('rejects a tampered ciphertext (auth tag check)', () => {
    const svc = new DeliverySecretEncryptionService();
    const encrypted = svc.encrypt('a-real-secret');
    const [iv, tag, data] = encrypted.split(':');
    const tampered = `${iv}:${tag}:${data.slice(0, -2)}ff`;
    expect(() => svc.decrypt(tampered)).toThrow();
  });
});
